import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import DatabaseCtor, { type Database } from 'better-sqlite3';
import { migrate } from './migrations.js';
import {
  CC_PER_CONTRACT,
  MICRO_PER_CENT,
  centsToMicro,
  formatCc,
  parseCountToCc,
  parseDollarsToMicro,
  proportionalShare,
} from '../money.js';
import type { ComboLeg, MarketCache, MarketInfo } from '../classify/index.js';
import type { NormalizedFill, RestSettlement } from '../kalshi/types.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { log } from '../log.js';

export type BetStatus =
  | 'open'
  | 'settled_win'
  | 'settled_loss'
  | 'closed_early_win'
  | 'closed_early_loss'
  | 'voided';

export interface BetRow {
  order_id: string;
  user_name: string;
  market_ticker: string;
  side: 'yes' | 'no';
  qty_cc: number;
  open_qty_cc: number;
  cost_micro: number;
  fees_micro: number;
  realized_pnl_micro: number;
  status: BetStatus;
  first_fill_ts_ms: number;
  last_fill_ts_ms: number;
  posted_at: number | null;
  /** Set after Discord accepts the win/loss post. 0 means a post is in flight. */
  result_posted_at: number | null;
  settled_at: number | null;
  created_at: number;
}

export interface FillResult {
  /** false when the fill was a duplicate (already processed). */
  inserted: boolean;
  /** For buys: the bet after this fill, and whether this fill created it. */
  bet?: BetRow;
  betCreated?: boolean;
  /** For sells: bets whose status became terminal because of this sell. */
  closedBets: BetRow[];
  /** Sell quantity that matched no open bet (position predates this app). */
  unmatchedSellCc: number;
}

export interface SettlementResult {
  inserted: boolean;
  gradedBets: BetRow[];
}

export interface LeaderboardRow {
  user_name: string;
  wins: number;
  losses: number;
  pushes: number;
  net_micro: number;
  bets: number;
}

export interface RegisteredUser {
  discord_user_id: string;
  name: string;
  api_key_id: string;
  private_key_pem: string;
  registered_at: number;
}

/** Net P&L used for win/loss decisions everywhere: realized minus all fees. */
export function netPnlMicro(bet: Pick<BetRow, 'realized_pnl_micro' | 'fees_micro'>): number {
  return bet.realized_pnl_micro - bet.fees_micro;
}

function terminalStatus(netMicro: number, settled: boolean): BetStatus {
  if (netMicro > 0) return settled ? 'settled_win' : 'closed_early_win';
  if (netMicro < 0) return settled ? 'settled_loss' : 'closed_early_loss';
  return 'voided';
}

/** Proceeds in micro-dollars for `qtyCc` at a per-contract price in micro-dollars. */
function proceedsMicro(pricePerContractMicro: number, qtyCc: number): number {
  return Math.round((pricePerContractMicro * qtyCc) / CC_PER_CONTRACT);
}

export class BetTrackerDb implements MarketCache {
  readonly db: Database;
  private readonly encryptionKey: Buffer;

  /**
   * `encryptionKey` encrypts registered_users.private_key_pem at rest (see
   * src/crypto.ts). Production callers must pass `cfg.encryptionKey` so reads and
   * writes use the same key across process restarts; it defaults to a fresh random
   * key so tests and throwaway scripts that never inspect raw SQLite bytes don't need
   * to supply one.
   */
  constructor(path: string, encryptionKey: Buffer = randomBytes(32)) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    // A redeploy can start this process while the outgoing one still holds the volume's
    // database; its shutdown is forced at 10s. Wait that out rather than throwing
    // SQLITE_BUSY out of the constructor, which would fail the whole deploy.
    this.db = new DatabaseCtor(path, { timeout: 15_000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    migrate(this.db);
    this.encryptionKey = encryptionKey;
  }

  close(): void {
    this.db.close();
  }

  // ---------- meta / cursors ----------

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  deleteMeta(key: string): boolean {
    return this.db.prepare('DELETE FROM meta WHERE key = ?').run(key).changes > 0;
  }

  // Cursors are namespaced per user so a newly added account starts tracking from
  // its own point in time and users never share a fill/settlement watermark.
  private fillsCursorKey(userName: string): string {
    return `fills_cursor_ts_ms:${userName}`;
  }

  private settlementsCursorKey(userName: string): string {
    return `settlements_cursor_ts:${userName}`;
  }

  getFillsCursorTsMs(userName: string): number {
    return Number(this.getMeta(this.fillsCursorKey(userName)) ?? 0);
  }

  setFillsCursorTsMs(userName: string, tsMs: number): void {
    this.setMeta(this.fillsCursorKey(userName), String(tsMs));
  }

  getSettlementsCursorTs(userName: string): number {
    return Number(this.getMeta(this.settlementsCursorKey(userName)) ?? 0);
  }

  setSettlementsCursorTs(userName: string, ts: number): void {
    this.setMeta(this.settlementsCursorKey(userName), String(ts));
  }

  // ---------- markets cache (MarketCache impl) ----------

  getMarketInfo(marketTicker: string): MarketInfo | undefined {
    const row = this.db.prepare('SELECT * FROM markets WHERE market_ticker = ?').get(marketTicker) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      marketTicker: row.market_ticker as string,
      eventTicker: (row.event_ticker as string | null) ?? undefined,
      seriesTicker: (row.series_ticker as string | null) ?? undefined,
      marketTitle: (row.market_title as string | null) ?? undefined,
      yesSubTitle: (row.yes_sub_title as string | null) ?? undefined,
      noSubTitle: (row.no_sub_title as string | null) ?? undefined,
      eventTitle: (row.event_title as string | null) ?? undefined,
      eventSubTitle: (row.event_sub_title as string | null) ?? undefined,
      scope: row.competition_scope == null ? undefined : (row.competition_scope as string),
      lineNote: row.line_note == null ? undefined : (row.line_note as string),
      seriesTitle: (row.series_title as string | null) ?? undefined,
      category: (row.category as string | null) ?? undefined,
      tags: row.tags_json ? (JSON.parse(row.tags_json as string) as string[]) : null,
      comboLegs: parseComboLegsJson(row.combo_legs_json),
      sport: row.sport as string,
      isSport: Boolean(row.is_sport),
      source: row.sport_source as MarketInfo['source'],
    };
  }

  saveMarketInfo(info: MarketInfo): void {
    this.db
      .prepare(
        `INSERT INTO markets (market_ticker, event_ticker, series_ticker, market_title, yes_sub_title, no_sub_title,
           event_title, event_sub_title, line_note, competition_scope, series_title, category, tags_json, combo_legs_json,
           sport, is_sport, sport_source, resolved_at)
         VALUES (@market_ticker, @event_ticker, @series_ticker, @market_title, @yes_sub_title, @no_sub_title,
           @event_title, @event_sub_title, @line_note, @competition_scope, @series_title, @category, @tags_json, @combo_legs_json,
           @sport, @is_sport, @sport_source, @resolved_at)
         ON CONFLICT(market_ticker) DO UPDATE SET
           market_title = excluded.market_title,
           yes_sub_title = excluded.yes_sub_title, no_sub_title = excluded.no_sub_title,
           event_title = excluded.event_title, event_sub_title = excluded.event_sub_title,
           line_note = excluded.line_note, competition_scope = excluded.competition_scope,
           series_title = excluded.series_title,
           sport = excluded.sport, is_sport = excluded.is_sport, sport_source = excluded.sport_source,
           tags_json = excluded.tags_json, combo_legs_json = excluded.combo_legs_json, resolved_at = excluded.resolved_at`,
      )
      .run({
        market_ticker: info.marketTicker,
        event_ticker: info.eventTicker ?? null,
        series_ticker: info.seriesTicker ?? null,
        market_title: info.marketTitle ?? null,
        yes_sub_title: info.yesSubTitle ?? null,
        no_sub_title: info.noSubTitle ?? null,
        event_title: info.eventTitle ?? null,
        event_sub_title: info.eventSubTitle ?? null,
        line_note: info.lineNote ?? null,
        competition_scope: info.scope ?? null,
        series_title: info.seriesTitle ?? null,
        category: info.category ?? null,
        tags_json: info.tags ? JSON.stringify(info.tags) : null,
        combo_legs_json: info.comboLegs !== undefined ? JSON.stringify(info.comboLegs) : null,
        sport: info.sport,
        is_sport: info.isSport ? 1 : 0,
        sport_source: info.source,
        resolved_at: Date.now(),
      });
  }

  // ---------- bets ----------

  getBet(orderId: string): BetRow | undefined {
    return this.db.prepare('SELECT * FROM bets WHERE order_id = ?').get(orderId) as BetRow | undefined;
  }

  markBetPosted(orderId: string): void {
    this.db.prepare('UPDATE bets SET posted_at = ? WHERE order_id = ? AND posted_at IS NULL').run(Date.now(), orderId);
  }

  /** Take the one in-flight slot for a win/loss post. False if another caller has it, or it already went out. */
  claimResultPost(orderId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE bets SET result_posted_at = 0
           WHERE order_id = ? AND status != 'open' AND result_posted_at IS NULL`,
        )
        .run(orderId).changes > 0
    );
  }

  markResultPosted(orderId: string): void {
    this.db.prepare(`UPDATE bets SET result_posted_at = ? WHERE order_id = ? AND result_posted_at = 0`).run(Date.now(), orderId);
  }

  /** Discord rejected the post, or the process died mid-send. Null means the next boot tries again. */
  releaseResultPost(orderId: string): void {
    this.db.prepare(`UPDATE bets SET result_posted_at = NULL WHERE order_id = ? AND result_posted_at = 0`).run(orderId);
  }

  /** A crash leaves the in-flight marker at 0. Clear those before anyone posts. */
  releaseResultPostClaims(): void {
    this.db.prepare(`UPDATE bets SET result_posted_at = NULL WHERE result_posted_at = 0`).run();
  }

  getUnpostedResults(): BetRow[] {
    return this.db
      .prepare(`SELECT * FROM bets WHERE status != 'open' AND result_posted_at IS NULL`)
      .all() as BetRow[];
  }

  getUnpostedBetsOlderThan(ageMs: number, now: number = Date.now()): BetRow[] {
    return this.db
      .prepare(`SELECT * FROM bets WHERE posted_at IS NULL AND first_fill_ts_ms <= ? ORDER BY first_fill_ts_ms`)
      .all(now - ageMs) as BetRow[];
  }

  /** Distinct user names that appear in the bets table (for name resolution in /bets). */
  getDistinctBetUserNames(): string[] {
    return (this.db.prepare('SELECT DISTINCT user_name FROM bets ORDER BY user_name').all() as { user_name: string }[]).map(
      (r) => r.user_name,
    );
  }

  /**
   * A user's bets for the `/bets` command: open (active) bets first, newest fill
   * first, then settled/closed bets, newest settled first. Capped at `cap` rows
   * total, but every open bet is always included even if that pushes past the cap —
   * open positions are the whole point of the command, so only settled rows are
   * dropped by the cap.
   */
  getBetsForUser(userName: string, cap = 25): BetRow[] {
    const open = this.db
      .prepare(
        `SELECT * FROM bets WHERE user_name = ? AND status = 'open'
         ORDER BY first_fill_ts_ms DESC, order_id DESC`,
      )
      .all(userName) as BetRow[];
    const settledSlots = Math.max(0, cap - open.length);
    const settled =
      settledSlots === 0
        ? []
        : (this.db
            .prepare(
              `SELECT * FROM bets WHERE user_name = ? AND status != 'open'
               ORDER BY settled_at DESC, last_fill_ts_ms DESC, order_id DESC
               LIMIT ?`,
            )
            .all(userName, settledSlots) as BetRow[]);
    return [...open, ...settled];
  }

  /** Settled count and net for the /bets header. The list itself is capped. */
  getSettledTotals(userName: string): { count: number; netMicro: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(realized_pnl_micro - fees_micro), 0) AS net
         FROM bets WHERE user_name = ? AND status != 'open'`,
      )
      .get(userName) as { count: number; net: number };
    return { count: row.count, netMicro: row.net };
  }

  /** Sum of open (untraded) quantity across a user's open bets on a ticker+side. */
  getOpenQtyCc(userName: string, marketTicker: string, side: 'yes' | 'no'): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(open_qty_cc), 0) AS open_cc FROM bets
         WHERE user_name = ? AND market_ticker = ? AND side = ? AND status = 'open'`,
      )
      .get(userName, marketTicker, side) as { open_cc: number };
    return row.open_cc;
  }

  /**
   * Record `qtyCc` of a position that existed before it was tracked.
   * Adds onto an open import for that user, ticker, and side (including a legacy
   * id with no side). A closed import keeps its id; the new size gets the next id.
   * `fees_micro` is 0 on purpose: Kalshi's lifetime fees would skew grading.
   * The row is marked posted (summary embed, not a new-bet post).
   * Returns false only when every id slot is already closed.
   */
  importPositionBet(input: {
    userName: string;
    ticker: string;
    side: 'yes' | 'no';
    qtyCc: number;
    costMicro: number;
    firstFillTsMs: number;
  }): boolean {
    const legacy = this.getBet(`import:${input.userName}:${input.ticker}`);
    if (legacy && this.sameOpenImport(legacy, input)) {
      this.addToOpenImport(legacy.order_id, input);
      return true;
    }

    const canonical = `import:${input.userName}:${input.ticker}:${input.side}`;
    for (let n = 0; n < 50; n++) {
      const orderId = n === 0 ? canonical : `${canonical}:${n}`;
      const bet = this.getBet(orderId);
      if (!bet) {
        this.insertImport(orderId, input);
        return true;
      }
      if (this.sameOpenImport(bet, input)) {
        this.addToOpenImport(orderId, input);
        return true;
      }
    }
    log.warn('import bet id exhausted', { user: input.userName, ticker: input.ticker, side: input.side });
    return false;
  }

  private sameOpenImport(
    bet: BetRow,
    input: { userName: string; ticker: string; side: 'yes' | 'no' },
  ): boolean {
    return (
      bet.status === 'open' &&
      bet.side === input.side &&
      bet.user_name === input.userName &&
      bet.market_ticker === input.ticker
    );
  }

  private addToOpenImport(
    orderId: string,
    input: { qtyCc: number; costMicro: number; firstFillTsMs: number },
  ): void {
    this.db
      .prepare(
        `UPDATE bets SET qty_cc = qty_cc + ?, open_qty_cc = open_qty_cc + ?, cost_micro = cost_micro + ?,
           last_fill_ts_ms = MAX(last_fill_ts_ms, ?)
         WHERE order_id = ?`,
      )
      .run(input.qtyCc, input.qtyCc, input.costMicro, input.firstFillTsMs, orderId);
  }

  private insertImport(
    orderId: string,
    input: {
      userName: string;
      ticker: string;
      side: 'yes' | 'no';
      qtyCc: number;
      costMicro: number;
      firstFillTsMs: number;
    },
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO bets (order_id, user_name, market_ticker, side, qty_cc, open_qty_cc, cost_micro,
           fees_micro, realized_pnl_micro, status, first_fill_ts_ms, last_fill_ts_ms, posted_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'open', ?, ?, ?, ?)`,
      )
      .run(
        orderId,
        input.userName,
        input.ticker,
        input.side,
        input.qtyCc,
        input.qtyCc,
        input.costMicro,
        input.firstFillTsMs,
        input.firstFillTsMs,
        now,
        now,
      );
  }

  /**
   * Kalshi reports one net side. An open import on the other side is a position
   * whose sell we never saw. Void it so settlement does not grade that side.
   * The exit price is unknown, so pnl stays 0 and no result post is sent.
   */
  voidOppositeImportBets(userName: string, ticker: string, side: 'yes' | 'no'): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE bets SET open_qty_cc = 0, status = 'voided',
           settled_at = COALESCE(settled_at, ?),
           result_posted_at = COALESCE(result_posted_at, ?)
         WHERE user_name = ? AND market_ticker = ? AND side != ? AND status = 'open'
           AND order_id LIKE 'import:%'`,
      )
      .run(now, now, userName, ticker, side);
  }

  // ---------- fill pipeline (DESIGN.md 5.1) ----------

  processFill(fill: NormalizedFill): FillResult {
    return this.db.transaction((): FillResult => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO fills (trade_id, user_name, order_id, market_ticker, action, side, count_cc,
             yes_price_micro, side_price_micro, fee_micro, ts_ms, source, raw_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          fill.tradeId,
          fill.userName,
          fill.orderId,
          fill.marketTicker,
          fill.action,
          fill.side,
          fill.countCc,
          fill.yesPriceMicro,
          fill.sidePriceMicro,
          fill.feeMicro,
          fill.tsMs,
          fill.source,
          JSON.stringify(fill.raw),
          Date.now(),
        ).changes;
      if (inserted === 0) return { inserted: false, closedBets: [], unmatchedSellCc: 0 };

      // advance this user's fills cursor
      const cursor = this.getFillsCursorTsMs(fill.userName);
      if (fill.tsMs > cursor) this.setFillsCursorTsMs(fill.userName, fill.tsMs);

      if (fill.action === 'buy') {
        const { bet, created } = this.applyBuy(fill);
        return { inserted: true, bet, betCreated: created, closedBets: [], unmatchedSellCc: 0 };
      }
      const sell = this.applySell(fill);
      return { inserted: true, ...sell };
    })();
  }

  private applyBuy(fill: NormalizedFill): { bet: BetRow; created: boolean } {
    const costMicro = proceedsMicro(fill.sidePriceMicro, fill.countCc);
    const existing = this.getBet(fill.orderId);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO bets (order_id, user_name, market_ticker, side, qty_cc, open_qty_cc, cost_micro, fees_micro,
             realized_pnl_micro, status, first_fill_ts_ms, last_fill_ts_ms, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', ?, ?, ?)`,
        )
        .run(
          fill.orderId,
          fill.userName,
          fill.marketTicker,
          fill.side,
          fill.countCc,
          fill.countCc,
          costMicro,
          fill.feeMicro,
          fill.tsMs,
          fill.tsMs,
          Date.now(),
        );
      return { bet: this.getBet(fill.orderId)!, created: true };
    }
    // A resting order can fill again after a full sell. Reopen it so the new
    // contracts are graded. Realized pnl from the earlier close stays.
    this.db
      .prepare(
        `UPDATE bets SET qty_cc = qty_cc + ?, open_qty_cc = open_qty_cc + ?, cost_micro = cost_micro + ?,
           fees_micro = fees_micro + ?, first_fill_ts_ms = MIN(first_fill_ts_ms, ?),
           last_fill_ts_ms = MAX(last_fill_ts_ms, ?),
           status = 'open', settled_at = NULL, result_posted_at = NULL
         WHERE order_id = ?`,
      )
      .run(fill.countCc, fill.countCc, costMicro, fill.feeMicro, fill.tsMs, fill.tsMs, fill.orderId);
    return { bet: this.getBet(fill.orderId)!, created: false };
  }

  /** FIFO-match a sell fill against open bets on (market, side). DESIGN.md 5.1 step 4. */
  private applySell(fill: NormalizedFill): { closedBets: BetRow[]; unmatchedSellCc: number } {
    const openBets = this.db
      .prepare(
        `SELECT * FROM bets WHERE user_name = ? AND market_ticker = ? AND side = ? AND status = 'open' AND open_qty_cc > 0
         ORDER BY first_fill_ts_ms, order_id`,
      )
      .all(fill.userName, fill.marketTicker, fill.side) as BetRow[];

    let remaining = fill.countCc;
    let feeConsumedBefore = 0;
    const closedBets: BetRow[] = [];

    for (const bet of openBets) {
      if (remaining <= 0) break;
      const q = Math.min(bet.open_qty_cc, remaining);
      const closedBefore = bet.qty_cc - bet.open_qty_cc;
      // telescoping cost attribution: exact over the lifetime of the bet
      const attributedCost =
        proportionalShare(bet.cost_micro, closedBefore + q, bet.qty_cc) -
        proportionalShare(bet.cost_micro, closedBefore, bet.qty_cc);
      const proceeds = proceedsMicro(fill.sidePriceMicro, q);
      // telescoping fee attribution across the bets this sell touches
      const feeAttr =
        proportionalShare(fill.feeMicro, feeConsumedBefore + q, fill.countCc) -
        proportionalShare(fill.feeMicro, feeConsumedBefore, fill.countCc);
      feeConsumedBefore += q;
      remaining -= q;

      const newOpen = bet.open_qty_cc - q;
      const newRealized = bet.realized_pnl_micro + proceeds - attributedCost;
      const newFees = bet.fees_micro + feeAttr;
      const newStatus: BetStatus = newOpen === 0 ? terminalStatus(newRealized - newFees, false) : 'open';
      this.db
        .prepare(
          `UPDATE bets SET open_qty_cc = ?, realized_pnl_micro = ?, fees_micro = ?, status = ?,
             last_fill_ts_ms = MAX(last_fill_ts_ms, ?), settled_at = CASE WHEN ? != 'open' THEN ? ELSE settled_at END
           WHERE order_id = ?`,
        )
        .run(newOpen, newRealized, newFees, newStatus, fill.tsMs, newStatus, Date.now(), bet.order_id);
      if (newStatus !== 'open') closedBets.push(this.getBet(bet.order_id)!);
    }

    if (remaining > 0) {
      log.warn('sell fill exceeded open bets (position predates tracker?)', {
        marketTicker: fill.marketTicker,
        side: fill.side,
        unmatchedCc: remaining,
        tradeId: fill.tradeId,
      });
    }
    return { closedBets, unmatchedSellCc: remaining };
  }

  // ---------- settlements (DESIGN.md 5.3) ----------

  applySettlement(s: RestSettlement, userName: string): SettlementResult {
    return this.db.transaction((): SettlementResult => {
      if (!this.recordSettlement(s, userName)) return { inserted: false, gradedBets: [] };
      const graded = this.gradeOpenBets(s, userName);

      // advance this user's cursor with a 60s overlap window; PK dedupes replays
      const settledSec = Math.floor(Date.parse(s.settled_time) / 1000);
      if (Number.isFinite(settledSec)) {
        const next = Math.max(this.getSettlementsCursorTs(userName), settledSec - 60);
        this.setSettlementsCursorTs(userName, next);
      }
      return { inserted: true, gradedBets: graded };
    })();
  }

  /** False when this settlement was already stored. */
  private recordSettlement(s: RestSettlement, userName: string): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO settlements (user_name, ticker, settled_time, event_ticker, market_result, value_micro,
             revenue_micro, fee_micro, raw_json, seen_at, matched_bets)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          userName,
          s.ticker,
          s.settled_time,
          s.event_ticker,
          s.market_result,
          settlementValueMicro(s),
          centsToMicro(s.revenue),
          parseDollarsToMicro(s.fee_cost),
          JSON.stringify(s),
          Date.now(),
        ).changes > 0
    );
  }

  private openBetsOn(userName: string, ticker: string): BetRow[] {
    return this.db
      .prepare(`SELECT * FROM bets WHERE user_name = ? AND market_ticker = ? AND status = 'open' AND open_qty_cc > 0`)
      .all(userName, ticker) as BetRow[];
  }

  private gradeOpenBets(s: RestSettlement, userName: string): BetRow[] {
    const graded: BetRow[] = [];
    const now = Date.now();
    for (const bet of this.openBetsOn(userName, s.ticker)) {
      const proceeds = proceedsMicro(payoutPerContract(s.market_result, bet.side, settlementValueMicro(s)), bet.open_qty_cc);
      const closedBefore = bet.qty_cc - bet.open_qty_cc;
      // remaining cost = total minus what earlier partial closes attributed (telescoping)
      const attributedCost = bet.cost_micro - proportionalShare(bet.cost_micro, closedBefore, bet.qty_cc);
      const newRealized = bet.realized_pnl_micro + proceeds - attributedCost;
      const status = terminalStatus(newRealized - bet.fees_micro, true);
      this.db
        .prepare(`UPDATE bets SET open_qty_cc = 0, realized_pnl_micro = ?, status = ?, settled_at = ? WHERE order_id = ?`)
        .run(newRealized, status, now, bet.order_id);
      graded.push(this.getBet(bet.order_id)!);
    }
    this.db
      .prepare('UPDATE settlements SET matched_bets = ? WHERE user_name = ? AND ticker = ? AND settled_time = ?')
      .run(graded.length, userName, s.ticker, s.settled_time);
    return graded;
  }

  hasBetOn(userName: string, ticker: string): boolean {
    return this.db.prepare('SELECT 1 FROM bets WHERE user_name = ? AND market_ticker = ? LIMIT 1').get(userName, ticker) !== undefined;
  }

  /**
   * Record a market that settled before this user was tracked, by running its fills
   * through the same steps a live bet takes. The settlement's own totals are not used
   * for money: Kalshi settles the net position, so they miss an early sale or a hedge.
   * They only confirm that no fill is missing. The bets are marked posted, so only
   * their results go out. A market that already has a bet is left alone.
   */
  importClosedMarket(userName: string, s: RestSettlement, fills: NormalizedFill[]): BetRow[] {
    return this.db.transaction((): BetRow[] => {
      if (this.hasBetOn(userName, s.ticker)) return [];

      let unmatchedSellCc = 0;
      for (const fill of [...fills].sort((a, b) => a.tsMs - b.tsMs)) {
        unmatchedSellCc += this.processFill(fill).unmatchedSellCc;
      }
      const heldCc = this.openBetsOn(userName, s.ticker).reduce(
        (sum, bet) => sum + (bet.side === 'yes' ? bet.open_qty_cc : -bet.open_qty_cc),
        0,
      );
      const settledCc = parseCountToCc(s.yes_count_fp) - parseCountToCc(s.no_count_fp);
      if (unmatchedSellCc > 0 || heldCc !== settledCc) {
        throw new FillsDoNotMatchError(s.ticker, heldCc, settledCc);
      }

      this.recordSettlement(s, userName);
      this.gradeOpenBets(s, userName);
      this.db
        .prepare('UPDATE bets SET posted_at = ?, settled_at = ? WHERE user_name = ? AND market_ticker = ?')
        .run(Date.now(), Date.parse(s.settled_time), userName, s.ticker);
      return this.db
        .prepare('SELECT * FROM bets WHERE user_name = ? AND market_ticker = ? ORDER BY first_fill_ts_ms, order_id')
        .all(userName, s.ticker) as BetRow[];
    })();
  }

  /** What `importClosedMarket` would record. Nothing is kept. */
  previewClosedMarket(userName: string, s: RestSettlement, fills: NormalizedFill[]): BetRow[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      return this.importClosedMarket(userName, s, fills);
    } finally {
      this.db.exec('ROLLBACK');
    }
  }

  countBets(): { finished: number; open: number; settlements: number } {
    return this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM bets WHERE status != 'open') AS finished,
                (SELECT COUNT(*) FROM bets WHERE status = 'open') AS open,
                (SELECT COUNT(*) FROM settlements) AS settlements`,
      )
      .get() as { finished: number; open: number; settlements: number };
  }

  /**
   * Delete every finished bet and stored settlement, for a fresh leaderboard. Open bets,
   * fills, users, and cursors stay. Moving a cursor forward would skip a market that
   * settled since the last poll and leave its bet open for good.
   */
  resetSettled(): { bets: number; settlements: number } {
    return this.db.transaction(() => ({
      bets: this.db.prepare(`DELETE FROM bets WHERE status != 'open'`).run().changes,
      settlements: this.db.prepare('DELETE FROM settlements').run().changes,
    }))();
  }

  // ---------- registered users (self-service Discord registration) ----------

  /**
   * Decrypt a stored private_key_pem, falling back to treating the value as legacy
   * plaintext (rows written before encryption-at-rest was added). Startup calls
   * {@link encryptLegacyPlaintextKeys} to rewrite those rows as ciphertext.
   */
  private decryptStoredPem(value: string, userName: string): string {
    try {
      return decryptSecret(value, this.encryptionKey);
    } catch {
      if (value.includes('PRIVATE KEY')) {
        log.error('registered user has a plaintext (pre-encryption) stored key; will encrypt on next migrate pass — run encryptLegacyPlaintextKeys() to fix', {
          user: userName,
        });
        return value;
      }
      throw new Error(`stored private key for ${userName} is neither valid ciphertext nor a recognizable PEM`);
    }
  }

  /**
   * One-time (idempotent) rewrite of legacy plaintext private_key_pem rows to
   * AES-GCM ciphertext under the current ENCRYPTION_KEY. Safe to call on every
   * boot — already-encrypted rows are left untouched.
   */
  encryptLegacyPlaintextKeys(): { migrated: number; alreadyEncrypted: number; skipped: number } {
    const rows = this.db.prepare('SELECT discord_user_id, name, private_key_pem FROM registered_users').all() as {
      discord_user_id: string;
      name: string;
      private_key_pem: string;
    }[];
    let migrated = 0;
    let alreadyEncrypted = 0;
    let skipped = 0;
    const update = this.db.prepare('UPDATE registered_users SET private_key_pem = ? WHERE discord_user_id = ?');

    for (const row of rows) {
      try {
        decryptSecret(row.private_key_pem, this.encryptionKey);
        alreadyEncrypted++;
        continue;
      } catch {
        // not valid ciphertext under this key — try legacy plaintext
      }

      if (!row.private_key_pem.includes('PRIVATE KEY')) {
        log.error('registered user key is neither ciphertext nor PEM; skipping', {
          user: row.name,
          discordUserId: row.discord_user_id,
        });
        skipped++;
        continue;
      }

      update.run(encryptSecret(row.private_key_pem, this.encryptionKey), row.discord_user_id);
      migrated++;
    }

    if (migrated > 0) {
      log.info('encrypted legacy plaintext registered-user keys', { migrated, alreadyEncrypted, skipped });
    }
    return { migrated, alreadyEncrypted, skipped };
  }

  getRegisteredUsers(): RegisteredUser[] {
    const rows = this.db.prepare('SELECT * FROM registered_users ORDER BY registered_at').all() as RegisteredUser[];
    return rows.map((r) => ({ ...r, private_key_pem: this.decryptStoredPem(r.private_key_pem, r.name) }));
  }

  getRegisteredUserByDiscordId(discordUserId: string): RegisteredUser | undefined {
    const row = this.db.prepare('SELECT * FROM registered_users WHERE discord_user_id = ?').get(discordUserId) as
      | RegisteredUser
      | undefined;
    if (!row) return undefined;
    return { ...row, private_key_pem: this.decryptStoredPem(row.private_key_pem, row.name) };
  }

  upsertRegisteredUser(user: RegisteredUser): void {
    this.db
      .prepare(
        `INSERT INTO registered_users (discord_user_id, name, api_key_id, private_key_pem, registered_at)
         VALUES (@discord_user_id, @name, @api_key_id, @private_key_pem, @registered_at)
         ON CONFLICT(discord_user_id) DO UPDATE SET
           name = excluded.name, api_key_id = excluded.api_key_id,
           private_key_pem = excluded.private_key_pem, registered_at = excluded.registered_at`,
      )
      .run({ ...user, private_key_pem: encryptSecret(user.private_key_pem, this.encryptionKey) });
  }

  deleteRegisteredUser(discordUserId: string): boolean {
    return this.db.prepare('DELETE FROM registered_users WHERE discord_user_id = ?').run(discordUserId).changes > 0;
  }

  /** Startup only knows the display name of the account Kalshi rejected, not its Discord id. */
  deleteRegisteredUserByName(name: string): boolean {
    return this.db.prepare('DELETE FROM registered_users WHERE name = ?').run(name).changes > 0;
  }

  // ---------- leaderboard ----------

  leaderboard(): LeaderboardRow[] {
    return this.db
      .prepare(
        `SELECT
           b.user_name AS user_name,
           SUM(CASE WHEN b.status IN ('settled_win','closed_early_win') THEN 1 ELSE 0 END) AS wins,
           SUM(CASE WHEN b.status IN ('settled_loss','closed_early_loss') THEN 1 ELSE 0 END) AS losses,
           SUM(CASE WHEN b.status = 'voided' THEN 1 ELSE 0 END) AS pushes,
           SUM(b.realized_pnl_micro - b.fees_micro) AS net_micro,
           COUNT(*) AS bets
         FROM bets b
         WHERE b.status != 'open'
         GROUP BY b.user_name
         ORDER BY net_micro DESC`,
      )
      .all() as LeaderboardRow[];
  }
}

/** The fills Kalshi returned do not explain the position it settled, so no profit can be trusted. */
export class FillsDoNotMatchError extends Error {
  constructor(ticker: string, heldCc: number, settledCc: number) {
    super(`${ticker}: fills leave a net position of ${formatCc(heldCc)}, but Kalshi settled ${formatCc(settledCc)}`);
    this.name = 'FillsDoNotMatchError';
  }
}

function settlementValueMicro(s: RestSettlement): number | null {
  return s.value === null || s.value === undefined ? null : centsToMicro(s.value);
}

function payoutPerContract(result: 'yes' | 'no' | 'scalar', side: 'yes' | 'no', valueMicro: number | null): number {
  if (result === 'scalar') {
    const yesPayout = valueMicro ?? 0;
    const noPayout = Math.max(0, 1_000_000 - yesPayout);
    return side === 'yes' ? yesPayout : noPayout;
  }
  return result === side ? 1_000_000 : 0;
}

/** NULL/missing column → undefined (stale pre-migration cache). Invalid JSON → undefined. */
function parseComboLegsJson(raw: unknown): ComboLeg[] | undefined {
  if (raw == null || raw === '') return undefined;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return undefined;
    const legs: ComboLeg[] = [];
    for (const item of parsed) {
      if (!item || (item.side !== 'yes' && item.side !== 'no') || typeof item.text !== 'string') continue;
      legs.push({
        side: item.side,
        text: item.text,
        marketTicker: typeof item.marketTicker === 'string' ? item.marketTicker : undefined,
      });
    }
    return legs;
  } catch {
    return undefined;
  }
}
