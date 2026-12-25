import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb, FillsDoNotMatchError, netPnlMicro } from '../src/db/index.js';
import { findClosedMarkets } from '../src/includeClosedBet.js';
import type { NormalizedFill, RestFill, RestSettlement } from '../src/kalshi/types.js';

const USER = 'Latino Heat';
const TICKER = 'KXNFLFIRSTTD-26DEC17SFLAC-SFCMCCAFFREY23';
const SETTLED = '2026-12-18T01:43:08.811Z';
const TRACKED_FROM_SEC = Date.parse('2026-12-18T02:00:00Z') / 1000;

function settlement(overrides: Partial<RestSettlement> = {}): RestSettlement {
  return {
    ticker: TICKER,
    event_ticker: 'KXNFLFIRSTTD-26DEC17SFLAC',
    market_result: 'yes',
    yes_count_fp: '15.30',
    yes_total_cost_dollars: '3.519000',
    no_count_fp: '0.00',
    no_total_cost_dollars: '0.000000',
    revenue: 1530,
    settled_time: SETTLED,
    fee_cost: '0.189700',
    value: 100,
    ...overrides,
  };
}

function fill(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  return {
    userName: USER,
    tradeId: 'trade-1',
    orderId: 'order-1',
    marketTicker: TICKER,
    action: 'buy',
    side: 'yes',
    countCc: 1530,
    yesPriceMicro: 230_000,
    sidePriceMicro: 230_000,
    feeMicro: 189_700,
    tsMs: Date.parse('2026-12-18T00:26:02.878Z'),
    source: 'backfill',
    raw: { trade_id: 'trade-1' },
    ...overrides,
  };
}

function restFill(overrides: Partial<RestFill> = {}): RestFill {
  return {
    fill_id: 'trade-1',
    trade_id: 'trade-1',
    order_id: 'order-1',
    ticker: TICKER,
    market_ticker: TICKER,
    side: 'yes',
    action: 'buy',
    outcome_side: 'yes',
    book_side: 'bid',
    count_fp: '15.30',
    yes_price_dollars: '0.23',
    no_price_dollars: '0.77',
    is_taker: true,
    created_time: '2026-12-18T00:26:02.878Z',
    fee_cost: '0.189700',
    ...overrides,
  };
}

describe('importClosedMarket', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
    db.setSettlementsCursorTs(USER, TRACKED_FROM_SEC);
    db.setFillsCursorTsMs(USER, TRACKED_FROM_SEC * 1000);
  });
  afterEach(() => db.close());

  it('records the bet once, leaves the cursors, and ignores a replayed fill', () => {
    const [bet, ...rest] = db.importClosedMarket(USER, settlement(), [fill()]);
    expect(rest).toEqual([]);
    expect(bet).toMatchObject({ order_id: 'order-1', status: 'settled_win', qty_cc: 1530, open_qty_cc: 0, settled_at: Date.parse(SETTLED) });
    expect(netPnlMicro(bet!)).toBe(11_591_300);
    expect(bet!.posted_at).not.toBeNull(); // no "placed a bet" card for an old bet
    expect(db.getUnpostedResults().map((b) => b.order_id)).toEqual(['order-1']);
    expect(db.getSettlementsCursorTs(USER)).toBe(TRACKED_FROM_SEC);
    expect(db.getFillsCursorTsMs(USER)).toBe(TRACKED_FROM_SEC * 1000);

    expect(db.importClosedMarket(USER, settlement(), [fill()])).toEqual([]);
    expect(db.processFill(fill()).inserted).toBe(false);
    expect(db.applySettlement(settlement(), USER).inserted).toBe(false);
    expect(db.leaderboard()).toEqual([expect.objectContaining({ user_name: USER, wins: 1, losses: 0, net_micro: 11_591_300, bets: 1 })]);
  });

  it('counts what an early sale brought in', () => {
    // Bought 10 at 40c, sold 4 at 70c, and the last 6 lost: +$2.80 - $4.00.
    const bets = db.importClosedMarket(USER, settlement({ market_result: 'no', yes_count_fp: '6.00', revenue: 0, value: 0 }), [
      fill({ tradeId: 'sell', orderId: 'order-2', action: 'sell', countCc: 400, sidePriceMicro: 700_000, feeMicro: 0, tsMs: 2 }),
      fill({ tradeId: 'buy', countCc: 1000, sidePriceMicro: 400_000, feeMicro: 0, tsMs: 1 }),
    ]);
    expect(bets.map((b) => [b.status, netPnlMicro(b)])).toEqual([['settled_loss', -1_200_000]]);
  });

  it.each([
    ['held', '10.00', '10.00', 1000],
    ['netted', '0.00', '0.00', 0],
  ])('grades a hedge the same when Kalshi reports both sides as %s', (_label, yes, no, revenue) => {
    // $4 of YES and $5 of NO on the same market pay $10 whatever happens.
    const bets = db.importClosedMarket(USER, settlement({ yes_count_fp: yes, no_count_fp: no, revenue }), [
      fill({ tradeId: 'y', orderId: 'yes', countCc: 1000, sidePriceMicro: 400_000, feeMicro: 0, tsMs: 1 }),
      fill({ tradeId: 'n', orderId: 'no', side: 'no', countCc: 1000, sidePriceMicro: 500_000, feeMicro: 0, tsMs: 2 }),
    ]);
    expect(bets.map(netPnlMicro)).toEqual([6_000_000, -5_000_000]);
  });

  it('grades a market whose settlement was already stored without a bet', () => {
    expect(db.applySettlement(settlement(), USER).gradedBets).toEqual([]);
    expect(db.importClosedMarket(USER, settlement(), [fill()])).toHaveLength(1);
  });

  it.each([
    ['a missing buy', []],
    ['only part of the position', [fill({ countCc: 500 })]],
    ['a sale with no buy', [fill(), fill({ tradeId: 's', action: 'sell', side: 'no', countCc: 100 })]],
  ])('writes nothing when the fills show %s', (_label, fills) => {
    expect(() => db.importClosedMarket(USER, settlement(), fills)).toThrow(FillsDoNotMatchError);
    expect(db.countBets()).toEqual({ finished: 0, open: 0, settlements: 0 });
    expect(db.processFill(fill()).inserted).toBe(true);
  });

  it('previews the same bets and keeps none of them', () => {
    expect(db.previewClosedMarket(USER, settlement(), [fill()]).map(netPnlMicro)).toEqual([11_591_300]);
    expect(() => db.previewClosedMarket(USER, settlement(), [])).toThrow(FillsDoNotMatchError);
    expect(db.countBets()).toEqual({ finished: 0, open: 0, settlements: 0 });
    expect(db.importClosedMarket(USER, settlement(), [fill()])).toHaveLength(1);
  });
});

describe('findClosedMarkets', () => {
  it('returns untracked markets held at settlement before tracking began, with every page of fills', async () => {
    const db = new BetTrackerDb(':memory:');
    db.processFill(fill({ tradeId: 'x', orderId: 'x', marketTicker: 'TRACKED' }));
    const client = {
      getAllSettlementsSince: async () => [
        settlement(),
        settlement({ ticker: 'TRACKED' }),
        settlement({ ticker: 'SOLD', yes_count_fp: '0.00' }),
        settlement({ ticker: 'LATER', settled_time: '2026-12-18T02:00:00Z' }),
      ],
      getFills: async ({ cursor }: { cursor?: string } = {}) =>
        cursor ? { fills: [restFill({ trade_id: 'trade-2' })], cursor: '' } : { fills: [restFill()], cursor: 'next' },
    };
    const { settledTickers, untracked } = await findClosedMarkets(client, db, USER, 0, TRACKED_FROM_SEC);
    expect([...settledTickers]).toEqual([TICKER, 'TRACKED']);
    expect(untracked.map((m) => [m.settlement.ticker, m.fills.map((f) => f.tradeId)])).toEqual([[TICKER, ['trade-1', 'trade-2']]]);
    db.close();
  });
});

describe('resetSettled', () => {
  it('deletes finished bets, and an open bet that settled moments ago is still graded', () => {
    const db = new BetTrackerDb(':memory:');
    db.setSettlementsCursorTs(USER, 1_000);
    db.processFill(fill({ tradeId: 'old', orderId: 'old', marketTicker: 'OLD' }));
    db.applySettlement(settlement({ ticker: 'OLD', settled_time: '1970-01-01T00:16:00Z' }), USER);
    db.processFill(fill());

    expect(db.resetSettled()).toEqual({ bets: 1, settlements: 1 });
    expect(db.countBets()).toEqual({ finished: 0, open: 1, settlements: 0 });
    expect(db.getSettlementsCursorTs(USER)).toBe(1_000);
    expect(db.applySettlement(settlement(), USER).gradedBets).toHaveLength(1);
    db.close();
  });
});

describe('the built commands', () => {
  let dir: string;
  let server: Server;
  let env: NodeJS.ProcessEnv;
  let cards: string[];
  let discordUp: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'include-closed-'));
    cards = [];
    discordUp = true;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const url = req.url ?? '';
        const json = (value: unknown, status = 200) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(value));
        };
        if (url.includes('/portfolio/settlements')) return json({ settlements: [settlement()], cursor: '' });
        if (url.includes('/portfolio/fills')) return json({ fills: [restFill()], cursor: '' });
        if (url.includes('/messages')) {
          if (!discordUp) return json({ message: 'Missing Access' }, 403);
          cards.push(JSON.parse(body).embeds[0].title);
          return json({ id: String(cards.length) });
        }
        return json({}, 404); // no market details and no leg images: cards fall back to the ticker
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      KALSHI_API_KEY_ID: 'key-1',
      KALSHI_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      USER_NAME: USER,
      DISCORD_BOT_TOKEN: 'token',
      DISCORD_CHANNEL_ID: '123456789012345678',
      ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      KALSHI_REST_BASE: `${base}/trade-api/v2`,
      DISCORD_API_BASE: `${base}/api/v10`,
      DB_PATH: join(dir, 'bets.db'),
    };
    const db = new BetTrackerDb(env.DB_PATH!);
    db.setSettlementsCursorTs(USER, TRACKED_FROM_SEC);
    db.close();
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  function command(file: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [`dist/cli/${file}.js`, ...args], { env });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });
  }
  function counts() {
    const db = new BetTrackerDb(env.DB_PATH!);
    const result = { ...db.countBets(), unposted: db.getUnpostedResults().length };
    db.close();
    return result;
  }

  it('previews, writes once, retries a refused card, then resets', async () => {
    const preview = await command('include-closed-bet', 'latino', 'heat');
    expect(preview.out).toContain('YES 15.30 cost $3.52 net $11.59 settled_win');
    expect(preview.code).toBe(0);
    expect(counts()).toEqual({ finished: 0, open: 0, settlements: 0, unposted: 0 });

    discordUp = false;
    expect((await command('include-closed-bet', USER, '--apply')).code).toBe(1);
    expect(counts()).toEqual({ finished: 1, open: 0, settlements: 1, unposted: 1 });
    expect(cards).toEqual([]);

    discordUp = true;
    expect((await command('include-closed-bet', USER, '--apply')).code).toBe(0);
    expect(cards).toEqual([expect.stringContaining('won'), expect.stringContaining('Leaderboard')]);
    expect((await command('include-closed-bet', USER, '--apply')).code).toBe(0);
    expect(cards).toHaveLength(2);

    await command('reset-settled');
    expect(counts().finished).toBe(1);
    await command('reset-settled', '--apply');
    expect(counts()).toEqual({ finished: 0, open: 0, settlements: 0, unposted: 0 });
  }, 40_000);
});
