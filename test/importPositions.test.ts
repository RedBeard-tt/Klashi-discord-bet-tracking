import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb } from '../src/db/index.js';
import { importOpenPositions } from '../src/importPositions.js';
import type { MarketPosition, NormalizedFill, RestSettlement } from '../src/kalshi/types.js';

function position(overrides: Partial<MarketPosition> = {}): MarketPosition {
  return {
    ticker: 'MKT-A',
    total_traded_dollars: '10.00',
    position_fp: '10.00',
    market_exposure_dollars: '4.00',
    realized_pnl_dollars: '0.00',
    fees_paid_dollars: '0.05',
    last_updated_ts: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function stubClient(positions: MarketPosition[]): { getAllMarketPositions: () => Promise<MarketPosition[]> } {
  return { getAllMarketPositions: async () => positions };
}

function buy(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  const yes = overrides.yesPriceMicro ?? 500_000;
  const side = overrides.side ?? 'yes';
  return {
    userName: 'Player 1',
    tradeId: 't-' + Math.random().toString(36).slice(2),
    orderId: 'real-1',
    marketTicker: 'MKT-A',
    action: 'buy',
    side,
    countCc: 300,
    yesPriceMicro: yes,
    sidePriceMicro: side === 'yes' ? yes : 1_000_000 - yes,
    feeMicro: 0,
    tsMs: 1_800_000_000_000, // newer than the imported position's last_updated_ts
    source: 'ws',
    raw: {},
    ...overrides,
  };
}

function settlement(overrides: Partial<RestSettlement> = {}): RestSettlement {
  return {
    ticker: 'MKT-A',
    event_ticker: 'E',
    market_result: 'yes',
    yes_count_fp: '10.00',
    yes_total_cost_dollars: '4.00',
    no_count_fp: '0.00',
    no_total_cost_dollars: '0.00',
    revenue: 1000,
    settled_time: '2026-02-01T00:00:00Z',
    fee_cost: '0.00',
    ...overrides,
  };
}

describe('importOpenPositions', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('imports a YES position using market exposure as cost, marked open and posted', async () => {
    const imported = await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    expect(imported).toEqual([{ ticker: 'MKT-A', side: 'yes', qtyCc: 1_000, costMicro: 4_000_000 }]);
    const bet = db.getBet('import:Player 1:MKT-A:yes')!;
    expect(bet.side).toBe('yes');
    expect(bet.open_qty_cc).toBe(1_000);
    expect(bet.cost_micro).toBe(4_000_000);
    expect(bet.fees_micro).toBe(0);
    expect(bet.status).toBe('open');
    expect(bet.posted_at).not.toBeNull();
  });

  it('treats a negative position_fp as a NO bet', async () => {
    const imported = await importOpenPositions(
      stubClient([position({ ticker: 'MKT-N', position_fp: '-5.00', market_exposure_dollars: '3.00' })]),
      db,
      'Player 1',
    );
    expect(imported[0]).toEqual({ ticker: 'MKT-N', side: 'no', qtyCc: 500, costMicro: 3_000_000 });
    expect(db.getBet('import:Player 1:MKT-N:no')!.side).toBe('no');
  });

  it('skips zero positions', async () => {
    const imported = await importOpenPositions(stubClient([position({ position_fp: '0.00' })]), db, 'Player 1');
    expect(imported).toEqual([]);
  });

  it('is idempotent: a second import inserts nothing', async () => {
    const client = stubClient([position()]);
    expect(await importOpenPositions(client, db, 'Player 1')).toHaveLength(1);
    expect(await importOpenPositions(client, db, 'Player 1')).toHaveLength(0);
    const count = db.db.prepare("SELECT COUNT(*) c FROM bets WHERE order_id LIKE 'import:%'").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('imports only the untracked remainder, priced as the proportional exposure share', async () => {
    // A real tracked open bet already covers 3 of the 10 held contracts.
    db.processFill(buy({ orderId: 'real-1', countCc: 300, side: 'yes' }));
    const imported = await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    // remainder = 10 - 3 = 7 contracts; cost = share of $4.00 for 700/1000 = $2.80
    expect(imported).toEqual([{ ticker: 'MKT-A', side: 'yes', qtyCc: 700, costMicro: 2_800_000 }]);
    const bet = db.getBet('import:Player 1:MKT-A:yes')!;
    expect(bet.open_qty_cc).toBe(700);
    expect(bet.cost_micro).toBe(2_800_000);
  });

  it('skips a ticker already fully tracked (remainder <= 0)', async () => {
    db.processFill(buy({ orderId: 'real-1', countCc: 1_000, side: 'yes' }));
    const imported = await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    expect(imported).toEqual([]);
    expect(db.getBet('import:Player 1:MKT-A:yes')).toBeUndefined();
  });

  it('grades an imported bet at settlement like any other bet (win)', async () => {
    await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    const res = db.applySettlement(settlement({ market_result: 'yes' }), 'Player 1');
    const bet = res.gradedBets[0]!;
    expect(bet.realized_pnl_micro).toBe(6_000_000); // payout $10.00 - cost $4.00
    expect(bet.status).toBe('settled_win');
    expect(bet.open_qty_cc).toBe(0);
  });

  it('grades an imported NO bet as a loss when the market resolves YES', async () => {
    await importOpenPositions(
      stubClient([position({ ticker: 'MKT-N', position_fp: '-10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    const res = db.applySettlement(settlement({ ticker: 'MKT-N', market_result: 'yes' }), 'Player 1');
    const bet = res.gradedBets[0]!;
    expect(bet.realized_pnl_micro).toBe(-4_000_000); // NO side gets no payout, loses the cost
    expect(bet.status).toBe('settled_loss');
  });

  it('a later sell FIFO-closes the imported bet before newer tracked bets', async () => {
    // Imported bet: 5 YES, last_updated in the past (so it is the oldest).
    await importOpenPositions(
      stubClient([position({ position_fp: '5.00', market_exposure_dollars: '2.00', last_updated_ts: '2026-01-01T00:00:00Z' })]),
      db,
      'Player 1',
    );
    // A newer, real tracked buy of 5 YES on the same ticker/side.
    db.processFill(buy({ orderId: 'real-2', countCc: 500, side: 'yes', tsMs: 1_800_000_000_000 }));

    // Sell 6 contracts: FIFO closes the 5-contract imported bet fully, then 1 of real-2.
    const r = db.processFill(
      buy({ orderId: 'real-2', action: 'sell', countCc: 600, side: 'yes', yesPriceMicro: 900_000, tsMs: 1_900_000_000_000 }),
    );
    expect(r.closedBets.map((b) => b.order_id)).toEqual(['import:Player 1:MKT-A:yes']);
    expect(db.getBet('import:Player 1:MKT-A:yes')!.open_qty_cc).toBe(0);
    expect(db.getBet('real-2')!.open_qty_cc).toBe(400);
  });

  it('adds a later remainder onto the open import instead of dropping it', async () => {
    await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    const imported = await importOpenPositions(
      stubClient([position({ position_fp: '15.00', market_exposure_dollars: '6.00' })]),
      db,
      'Player 1',
    );
    expect(imported).toEqual([{ ticker: 'MKT-A', side: 'yes', qtyCc: 500, costMicro: 2_000_000 }]);
    const bet = db.getBet('import:Player 1:MKT-A:yes')!;
    expect(bet.qty_cc).toBe(1_500);
    expect(bet.cost_micro).toBe(6_000_000);
    const count = db.db.prepare("SELECT COUNT(*) c FROM bets WHERE order_id LIKE 'import:%'").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('imports the new side after a flip and voids the stale import', async () => {
    await importOpenPositions(
      stubClient([position({ position_fp: '10.00', market_exposure_dollars: '4.00' })]),
      db,
      'Player 1',
    );
    const imported = await importOpenPositions(
      stubClient([position({ position_fp: '-5.00', market_exposure_dollars: '3.00' })]),
      db,
      'Player 1',
    );
    expect(imported).toEqual([{ ticker: 'MKT-A', side: 'no', qtyCc: 500, costMicro: 3_000_000 }]);
    expect(db.getBet('import:Player 1:MKT-A:yes')!.status).toBe('voided');
    expect(db.getBet('import:Player 1:MKT-A:yes')!.open_qty_cc).toBe(0);
    expect(db.getBet('import:Player 1:MKT-A:no')!.status).toBe('open');
    expect(db.getBet('import:Player 1:MKT-A:no')!.open_qty_cc).toBe(500);
  });
});
