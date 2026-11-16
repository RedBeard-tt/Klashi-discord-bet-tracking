import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb, netPnlMicro } from '../src/db/index.js';
import type { NormalizedFill, RestSettlement } from '../src/kalshi/types.js';

function fill(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  const yes = overrides.yesPriceMicro ?? 750_000;
  const side = overrides.side ?? 'yes';
  return {
    userName: 'Player 1',
    tradeId: 't-' + Math.random().toString(36).slice(2),
    orderId: 'order-1',
    marketTicker: 'KXNFLGAME-26SEP08-DET',
    action: 'buy',
    side,
    countCc: 1_000, // 10 contracts
    yesPriceMicro: yes,
    sidePriceMicro: side === 'yes' ? yes : 1_000_000 - yes,
    feeMicro: 70_000, // $0.07
    tsMs: 1_700_000_000_000,
    source: 'ws',
    raw: {},
    ...overrides,
  };
}

function settlement(overrides: Partial<RestSettlement> = {}): RestSettlement {
  return {
    ticker: 'KXNFLGAME-26SEP08-DET',
    event_ticker: 'KXNFLGAME-26SEP08',
    market_result: 'yes',
    yes_count_fp: '10.00',
    yes_total_cost_dollars: '7.50',
    no_count_fp: '0.00',
    no_total_cost_dollars: '0.00',
    revenue: 1000,
    settled_time: '2026-09-09T00:00:00Z',
    fee_cost: '0.00',
    ...overrides,
  };
}

describe('BetTrackerDb', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('replaying the same fill twice yields one row and one mutation', () => {
    const f = fill({ tradeId: 'dup' });
    const r1 = db.processFill(f);
    const r2 = db.processFill({ ...f, source: 'backfill' });
    expect(r1.inserted).toBe(true);
    expect(r2.inserted).toBe(false);
    const bet = db.getBet('order-1')!;
    expect(bet.qty_cc).toBe(1_000);
    expect(bet.cost_micro).toBe(7_500_000); // 10 contracts @ $0.75
    expect(bet.user_name).toBe('Player 1');
    const count = db.db.prepare('SELECT COUNT(*) c FROM fills').get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('aggregates multiple buy fills of the same order into one bet', () => {
    db.processFill(fill({ tradeId: 'a', countCc: 600, tsMs: 1_700_000_000_000 }));
    const r = db.processFill(fill({ tradeId: 'b', countCc: 400, tsMs: 1_700_000_000_500 }));
    expect(r.betCreated).toBe(false);
    const bet = r.bet!;
    expect(bet.qty_cc).toBe(1_000);
    expect(bet.open_qty_cc).toBe(1_000);
    expect(bet.fees_micro).toBe(140_000);
    expect(bet.status).toBe('open');
  });

  it('advances the fills cursor per user', () => {
    db.processFill(fill({ tradeId: 'a', tsMs: 100 }));
    db.processFill(fill({ tradeId: 'b', tsMs: 50 })); // older, must not regress
    expect(db.getFillsCursorTsMs('Player 1')).toBe(100);
    expect(db.getFillsCursorTsMs('Player 2')).toBe(0); // isolated per user
  });

  it('grades a buy-then-settle win with fees deducted', () => {
    db.processFill(fill({ tradeId: 'a' })); // 10 @ 0.75 yes, fee 0.07
    const res = db.applySettlement(settlement({ market_result: 'yes' }), 'Player 1');
    expect(res.inserted).toBe(true);
    expect(res.gradedBets).toHaveLength(1);
    const bet = res.gradedBets[0]!;
    // payout 10_000_000 - cost 7_500_000 = 2_500_000; net = 2_500_000 - 70_000
    expect(bet.realized_pnl_micro).toBe(2_500_000);
    expect(netPnlMicro(bet)).toBe(2_430_000);
    expect(bet.status).toBe('settled_win');
    expect(bet.open_qty_cc).toBe(0);
  });

  it('grades a loss when the market resolves against the held side', () => {
    db.processFill(fill({ tradeId: 'a', side: 'no', yesPriceMicro: 750_000 })); // NO @ 0.25
    const res = db.applySettlement(settlement({ market_result: 'yes' }), 'Player 1');
    const bet = res.gradedBets[0]!;
    expect(bet.realized_pnl_micro).toBe(-2_500_000); // lost the $2.50 stake
    expect(bet.status).toBe('settled_loss');
  });

  it('duplicate settlement replay is a no-op', () => {
    db.processFill(fill({ tradeId: 'a' }));
    const r1 = db.applySettlement(settlement(), 'Player 1');
    const r2 = db.applySettlement(settlement(), 'Player 1');
    expect(r1.gradedBets).toHaveLength(1);
    expect(r2.inserted).toBe(false);
    expect(r2.gradedBets).toHaveLength(0);
  });

  it('settlement for an unknown ticker is stored but grades nothing', () => {
    const r = db.applySettlement(settlement({ ticker: 'KXSOMETHINGELSE-1' }), 'Player 1');
    expect(r.inserted).toBe(true);
    expect(r.gradedBets).toHaveLength(0);
    const row = db.db.prepare('SELECT matched_bets FROM settlements').get() as { matched_bets: number };
    expect(row.matched_bets).toBe(0);
  });

  it('closes a bet early via a full sell, graded by realized pnl', () => {
    db.processFill(fill({ tradeId: 'buy1' })); // 10 @ 0.75, fee 0.07
    const r = db.processFill(
      fill({ tradeId: 'sell1', action: 'sell', yesPriceMicro: 900_000, feeMicro: 50_000, tsMs: 1_700_000_100_000 }),
    );
    expect(r.closedBets).toHaveLength(1);
    const bet = r.closedBets[0]!;
    // proceeds 9_000_000 - cost 7_500_000 = 1_500_000; fees 0.07 + 0.05
    expect(bet.realized_pnl_micro).toBe(1_500_000);
    expect(bet.fees_micro).toBe(120_000);
    expect(bet.status).toBe('closed_early_win');
    // a later settlement of the market must not re-grade it
    const s = db.applySettlement(settlement({ market_result: 'no' }), 'Player 1');
    expect(s.gradedBets).toHaveLength(0);
    expect(db.getBet('order-1')!.status).toBe('closed_early_win');
  });

  it('partial sell then settlement combines realized and settlement pnl', () => {
    db.processFill(fill({ tradeId: 'buy1' })); // 10 @ 0.75 = 7.50, fee 0.07
    db.processFill(
      fill({ tradeId: 'sell1', action: 'sell', countCc: 400, yesPriceMicro: 800_000, feeMicro: 20_000 }),
    ); // sell 4 @ 0.80 -> proceeds 3.20, cost share 3.00, realized +0.20
    let bet = db.getBet('order-1')!;
    expect(bet.status).toBe('open');
    expect(bet.open_qty_cc).toBe(600);
    expect(bet.realized_pnl_micro).toBe(200_000);

    const res = db.applySettlement(settlement({ market_result: 'yes' }), 'Player 1');
    bet = res.gradedBets[0]!;
    // settlement: payout 6.00 - remaining cost 4.50 = +1.50; total realized 1.70
    expect(bet.realized_pnl_micro).toBe(1_700_000);
    expect(netPnlMicro(bet)).toBe(1_700_000 - 90_000);
    expect(bet.status).toBe('settled_win');
  });

  it('FIFO-matches sells across multiple bets on the same market/side', () => {
    db.processFill(fill({ tradeId: 'b1', orderId: 'o1', countCc: 500, tsMs: 1_000 }));
    db.processFill(fill({ tradeId: 'b2', orderId: 'o2', countCc: 500, tsMs: 2_000 }));
    const r = db.processFill(
      fill({ tradeId: 's1', action: 'sell', countCc: 700, yesPriceMicro: 100_000, feeMicro: 0, tsMs: 3_000 }),
    );
    // oldest bet o1 (5) fully closed at a loss, o2 partially (2 of 5)
    expect(r.closedBets.map((b) => b.order_id)).toEqual(['o1']);
    expect(r.closedBets[0]!.status).toBe('closed_early_loss');
    const o2 = db.getBet('o2')!;
    expect(o2.status).toBe('open');
    expect(o2.open_qty_cc).toBe(300);
    expect(r.unmatchedSellCc).toBe(0);
  });

  it('reports unmatched sell quantity when position predates the tracker', () => {
    const r = db.processFill(fill({ tradeId: 's-orphan', action: 'sell', countCc: 300 }));
    expect(r.inserted).toBe(true);
    expect(r.unmatchedSellCc).toBe(300);
    expect(r.closedBets).toHaveLength(0);
  });

  it('grades scalar settlements from the value field for both sides', () => {
    db.processFill(fill({ tradeId: 'y', orderId: 'oy', side: 'yes', yesPriceMicro: 400_000 })); // 10 yes @ .40
    db.processFill(fill({ tradeId: 'n', orderId: 'on', side: 'no', yesPriceMicro: 400_000 })); // 10 no @ .60
    const res = db.applySettlement(settlement({ market_result: 'scalar', value: 70 }), 'Player 1'); // yes pays $0.70
    const oy = res.gradedBets.find((b) => b.order_id === 'oy')!;
    const on = res.gradedBets.find((b) => b.order_id === 'on')!;
    expect(oy.realized_pnl_micro).toBe(3_000_000); // 7.00 - 4.00
    expect(oy.status).toBe('settled_win');
    expect(on.realized_pnl_micro).toBe(-3_000_000); // 3.00 - 6.00
    expect(on.status).toBe('settled_loss');
  });

  it('grades exactly-zero net pnl as voided', () => {
    db.processFill(fill({ tradeId: 'a', feeMicro: 0, yesPriceMicro: 500_000 })); // 10 @ .50, no fee
    db.processFill(fill({ tradeId: 's', action: 'sell', feeMicro: 0, yesPriceMicro: 500_000 }));
    expect(db.getBet('order-1')!.status).toBe('voided');
  });

  it('imports a position bet as an open, posted, fee-free bet and adds a later remainder', () => {
    const input = {
      userName: 'Player 1',
      ticker: 'MKT-IMP',
      side: 'yes' as const,
      qtyCc: 1_000,
      costMicro: 4_000_000,
      firstFillTsMs: 1_600_000_000_000,
    };
    expect(db.importPositionBet(input)).toBe(true);
    expect(db.importPositionBet({ ...input, qtyCc: 200, costMicro: 800_000 })).toBe(true);
    const bet = db.getBet('import:Player 1:MKT-IMP:yes')!;
    expect(bet.qty_cc).toBe(1_200);
    expect(bet.open_qty_cc).toBe(1_200);
    expect(bet.cost_micro).toBe(4_800_000);
    expect(bet.fees_micro).toBe(0); // lifetime Kalshi fees excluded to avoid skewing grading
    expect(bet.status).toBe('open');
    expect(bet.posted_at).not.toBeNull(); // announced via summary embed, not a new-bet post
    expect(bet.first_fill_ts_ms).toBe(1_600_000_000_000);
  });

  it('starts a new import row after the previous one is closed, and still grows a legacy id', () => {
    const input = {
      userName: 'Player 1',
      ticker: 'MKT-IMP',
      side: 'yes' as const,
      qtyCc: 1_000,
      costMicro: 4_000_000,
      firstFillTsMs: 1_600_000_000_000,
    };
    db.importPositionBet(input);
    db.db.prepare(`UPDATE bets SET status = 'closed_early_win', open_qty_cc = 0 WHERE order_id = ?`).run('import:Player 1:MKT-IMP:yes');
    expect(db.importPositionBet({ ...input, qtyCc: 100, costMicro: 100_000 })).toBe(true);
    expect(db.getBet('import:Player 1:MKT-IMP:yes:1')!.open_qty_cc).toBe(100);

    db.db.prepare(`UPDATE bets SET order_id = ? WHERE order_id = ?`).run('import:Player 1:LEGACY', 'import:Player 1:MKT-IMP:yes:1');
    db.db.prepare(`UPDATE bets SET status = 'open', open_qty_cc = 100, market_ticker = 'LEGACY' WHERE order_id = ?`).run('import:Player 1:LEGACY');
    expect(db.importPositionBet({ ...input, ticker: 'LEGACY', qtyCc: 50, costMicro: 50_000 })).toBe(true);
    expect(db.getBet('import:Player 1:LEGACY')!.qty_cc).toBe(150);
  });

  it('reopens a closed order when it fills again, then settlement grades the new contracts', () => {
    db.processFill(fill({ tradeId: 'buy1', feeMicro: 0 })); // 10 @ 0.75
    db.processFill(fill({ tradeId: 'sell1', action: 'sell', feeMicro: 0, yesPriceMicro: 900_000, tsMs: 1_700_000_100_000 }));
    expect(db.getBet('order-1')!.status).toBe('closed_early_win');

    db.processFill(fill({ tradeId: 'buy2', feeMicro: 0, tsMs: 1_700_000_200_000 }));
    const reopened = db.getBet('order-1')!;
    expect(reopened.status).toBe('open');
    expect(reopened.open_qty_cc).toBe(1_000);
    expect(reopened.qty_cc).toBe(2_000);
    expect(reopened.realized_pnl_micro).toBe(1_500_000);

    const res = db.applySettlement(settlement(), 'Player 1');
    expect(res.gradedBets).toHaveLength(1);
    expect(res.gradedBets[0]!.status).toBe('settled_win');
    expect(res.gradedBets[0]!.realized_pnl_micro).toBe(4_000_000);
  });

  it('claims a result post once, and a crash marker is cleared for a retry', () => {
    db.processFill(fill({ tradeId: 'a' }));
    expect(db.claimResultPost('order-1')).toBe(false); // still open
    db.applySettlement(settlement(), 'Player 1');
    expect(db.getUnpostedResults().map((b) => b.order_id)).toEqual(['order-1']);
    expect(db.claimResultPost('order-1')).toBe(true);
    expect(db.claimResultPost('order-1')).toBe(false);
    db.releaseResultPost('order-1');
    db.db.prepare(`UPDATE bets SET result_posted_at = 0 WHERE order_id = ?`).run('order-1');
    db.releaseResultPostClaims();
    expect(db.claimResultPost('order-1')).toBe(true);
    db.markResultPosted('order-1');
    expect(db.claimResultPost('order-1')).toBe(false);
    expect(db.getUnpostedResults()).toEqual([]);
  });

  it('sums a user open quantity on a ticker+side for the import overlap guard', () => {
    db.processFill(fill({ tradeId: 'a', orderId: 'o1', countCc: 300, side: 'yes' }));
    db.processFill(fill({ tradeId: 'b', orderId: 'o2', countCc: 200, side: 'yes' }));
    db.processFill(fill({ tradeId: 'c', orderId: 'o3', countCc: 500, side: 'no', yesPriceMicro: 400_000 }));
    expect(db.getOpenQtyCc('Player 1', 'KXNFLGAME-26SEP08-DET', 'yes')).toBe(500);
    expect(db.getOpenQtyCc('Player 1', 'KXNFLGAME-26SEP08-DET', 'no')).toBe(500);
    expect(db.getOpenQtyCc('Player 2', 'KXNFLGAME-26SEP08-DET', 'yes')).toBe(0);
  });

  it('leaderboard aggregates W/L/push and net by user', () => {
    // Alice: one win
    db.processFill(fill({ tradeId: 'a1', orderId: 'ao1', userName: 'Alice', feeMicro: 0 }));
    db.applySettlement(settlement({ market_result: 'yes' }), 'Alice');
    // Bob: one loss, one win on a different market
    db.processFill(fill({ tradeId: 'b1', orderId: 'bo1', userName: 'Bob', marketTicker: 'M-NBA', feeMicro: 0 }));
    db.processFill(
      fill({ tradeId: 'b2', orderId: 'bo2', userName: 'Bob', marketTicker: 'M-NBA', side: 'no', yesPriceMicro: 750_000, feeMicro: 0 }),
    );
    db.applySettlement(settlement({ ticker: 'M-NBA', market_result: 'no', settled_time: '2026-09-10T00:00:00Z' }), 'Bob');

    const rows = db.leaderboard();
    const alice = rows.find((r) => r.user_name === 'Alice')!;
    const bob = rows.find((r) => r.user_name === 'Bob')!;
    expect(alice.wins).toBe(1);
    expect(alice.losses).toBe(0);
    expect(alice.net_micro).toBe(2_500_000);
    expect(bob.wins).toBe(1); // NO bet won
    expect(bob.losses).toBe(1); // YES bet lost
    expect(bob.net_micro).toBe(7_500_000 - 7_500_000); // +7.50 (no) -7.50 (yes)
    // sorted by net desc
    expect(rows[0]!.user_name).toBe('Alice');
  });

  it('settlement cursor advances per user with overlap and never regresses', () => {
    db.applySettlement(settlement({ ticker: 'A', settled_time: '2026-09-09T00:10:00Z' }), 'Player 1');
    const c1 = db.getSettlementsCursorTs('Player 1');
    expect(c1).toBe(Math.floor(Date.parse('2026-09-09T00:10:00Z') / 1000) - 60);
    db.applySettlement(settlement({ ticker: 'B', settled_time: '2026-09-08T00:00:00Z' }), 'Player 1'); // older
    expect(db.getSettlementsCursorTs('Player 1')).toBe(c1);
    expect(db.getSettlementsCursorTs('Player 2')).toBe(0); // isolated per user
  });

  it("one user's sell does not close another user's bet on the same market ticker", () => {
    // Both users buy 10 YES on the same ticker as separate Kalshi orders.
    db.processFill(fill({ tradeId: 'a-buy', orderId: 'a-order', userName: 'Alice' }));
    db.processFill(fill({ tradeId: 'b-buy', orderId: 'b-order', userName: 'Bob' }));

    // Alice sells her entire position.
    const r = db.processFill(
      fill({ tradeId: 'a-sell', orderId: 'a-order', userName: 'Alice', action: 'sell', yesPriceMicro: 900_000, tsMs: 1_700_000_100_000 }),
    );
    expect(r.closedBets.map((b) => b.order_id)).toEqual(['a-order']);
    expect(r.unmatchedSellCc).toBe(0);
    // Bob's bet must be untouched.
    const bob = db.getBet('b-order')!;
    expect(bob.status).toBe('open');
    expect(bob.open_qty_cc).toBe(1_000);

    // A per-user settlement grades only that user's remaining open bet.
    const sBob = db.applySettlement(settlement({ market_result: 'yes' }), 'Bob');
    expect(sBob.gradedBets.map((b) => b.order_id)).toEqual(['b-order']);
    const sAlice = db.applySettlement(settlement({ market_result: 'yes' }), 'Alice');
    expect(sAlice.gradedBets).toHaveLength(0); // already closed early
    expect(db.getBet('a-order')!.status).toBe('closed_early_win');
    expect(db.getBet('b-order')!.status).toBe('settled_win');
  });

  it('getBetsForUser lists open bets first (newest first), then settled', () => {
    db.processFill(fill({ tradeId: 'o-old', orderId: 'open-old', marketTicker: 'M-OLD', tsMs: 1_000 }));
    db.processFill(fill({ tradeId: 'o-new', orderId: 'open-new', marketTicker: 'M-NEW', tsMs: 5_000 }));
    db.processFill(fill({ tradeId: 's', orderId: 'settled-1', marketTicker: 'M-SET', tsMs: 2_000 }));
    db.applySettlement(settlement({ ticker: 'M-SET' }), 'Player 1');

    const bets = db.getBetsForUser('Player 1');
    expect(bets.map((b) => b.order_id)).toEqual(['open-new', 'open-old', 'settled-1']);
    expect(bets[0]!.status).toBe('open');
    expect(bets.at(-1)!.status).toBe('settled_win');
  });

  it('getBetsForUser includes every open bet even past the cap, dropping settled', () => {
    for (let i = 0; i < 4; i++) {
      db.processFill(fill({ tradeId: `o${i}`, orderId: `open-${i}`, marketTicker: `M-O${i}`, tsMs: 1_000 + i }));
    }
    for (let i = 0; i < 2; i++) {
      db.processFill(fill({ tradeId: `s${i}`, orderId: `set-${i}`, marketTicker: `M-S${i}`, tsMs: 500 + i }));
      db.applySettlement(settlement({ ticker: `M-S${i}` }), 'Player 1');
    }
    const bets = db.getBetsForUser('Player 1', 3); // cap below the open-bet count
    expect(bets).toHaveLength(4); // all open bets survive; no settled slots left
    expect(bets.every((b) => b.status === 'open')).toBe(true);
  });

  it('getBetsForUser fills the remaining slots with the newest settled bets under the cap', () => {
    db.processFill(fill({ tradeId: 'o', orderId: 'open-1', marketTicker: 'M-O', tsMs: 9_000 }));
    for (let i = 0; i < 5; i++) {
      db.processFill(fill({ tradeId: `s${i}`, orderId: `set-${i}`, marketTicker: `M-S${i}`, tsMs: 100 + i }));
      db.applySettlement(settlement({ ticker: `M-S${i}` }), 'Player 1');
    }
    const bets = db.getBetsForUser('Player 1', 3);
    expect(bets).toHaveLength(3);
    expect(bets[0]!.order_id).toBe('open-1');
    expect(bets.slice(1).every((b) => b.status !== 'open')).toBe(true);
    // 5 settled wins are in the database; the list only shows 2 of them.
    expect(db.getSettledTotals('Player 1').count).toBe(5);
  });

  it('getBetsForUser is scoped to one user; getDistinctBetUserNames lists all', () => {
    db.processFill(fill({ tradeId: 'a', orderId: 'ao', userName: 'Alice', marketTicker: 'M-A' }));
    db.processFill(fill({ tradeId: 'b', orderId: 'bo', userName: 'Bob', marketTicker: 'M-B' }));
    expect(db.getBetsForUser('Alice').map((b) => b.order_id)).toEqual(['ao']);
    expect(db.getBetsForUser('Bob').map((b) => b.order_id)).toEqual(['bo']);
    expect(db.getDistinctBetUserNames()).toEqual(['Alice', 'Bob']);
  });

  it('the same settlement (ticker+time) applies once per user via the per-user PK', () => {
    db.processFill(fill({ tradeId: 'a-buy', orderId: 'a-order', userName: 'Alice' })); // YES
    db.processFill(fill({ tradeId: 'b-buy', orderId: 'b-order', userName: 'Bob', side: 'no' })); // NO

    const sAlice = db.applySettlement(settlement({ market_result: 'yes' }), 'Alice');
    const sBob = db.applySettlement(settlement({ market_result: 'yes' }), 'Bob');
    expect(sAlice.inserted).toBe(true);
    expect(sBob.inserted).toBe(true); // not a duplicate: different user in the PK

    // Two settlement rows exist, one per user.
    const count = db.db.prepare('SELECT COUNT(*) c FROM settlements').get() as { c: number };
    expect(count.c).toBe(2);

    // Each user's own bet is graded correctly by the shared market result.
    expect(db.getBet('a-order')!.status).toBe('settled_win');
    expect(db.getBet('b-order')!.status).toBe('settled_loss');

    // Replaying either user's settlement is still a no-op.
    expect(db.applySettlement(settlement({ market_result: 'yes' }), 'Alice').inserted).toBe(false);
  });

  it('round-trips structured combo legs on market cache rows', () => {
    db.saveMarketInfo({
      marketTicker: 'KXMVECROSSCATEGORY-SHARD1-S2026BFDD-78A4',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      scope: '1st Half Winner',
      lineNote: 'including overtime',
      eventSubTitle: 'CHA vs PHX (Nov 12)',
      comboLegs: [
        { side: 'yes', text: 'Lakers ML', marketTicker: 'KXLEG-A' },
        { side: 'no', text: 'Over 220.5', marketTicker: 'KXLEG-B' },
      ],
    });
    const loaded = db.getMarketInfo('KXMVECROSSCATEGORY-SHARD1-S2026BFDD-78A4');
    expect(loaded?.comboLegs).toEqual([
      { side: 'yes', text: 'Lakers ML', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'Over 220.5', marketTicker: 'KXLEG-B' },
    ]);
    expect(loaded?.scope).toBe('1st Half Winner');
    expect(loaded?.lineNote).toBe('including overtime');
    expect(loaded?.eventSubTitle).toBe('CHA vs PHX (Nov 12)');
  });

  it('treats missing combo_legs_json as undefined so stale KXMVE rows can refresh', () => {
    db.saveMarketInfo({
      marketTicker: 'KXNFLGAME-26SEP08-DET',
      sport: 'Football',
      isSport: true,
      source: 'tags',
    });
    expect(db.getMarketInfo('KXNFLGAME-26SEP08-DET')?.comboLegs).toBeUndefined();
  });
});
