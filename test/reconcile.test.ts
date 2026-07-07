import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb, type BetRow } from '../src/db/index.js';
import { Reconciler } from '../src/reconcile/index.js';
import type { KalshiClient } from '../src/kalshi/client.js';
import type { NormalizedFill, RestSettlement } from '../src/kalshi/types.js';

function buyFill(orderId: string, ticker: string, side: 'yes' | 'no' = 'yes'): NormalizedFill {
  const yes = 600_000;
  return {
    userName: 'Player 1',
    tradeId: `t-${orderId}`,
    orderId,
    marketTicker: ticker,
    action: 'buy',
    side,
    countCc: 1000,
    yesPriceMicro: yes,
    sidePriceMicro: side === 'yes' ? yes : 1_000_000 - yes,
    feeMicro: 0,
    tsMs: 1_700_000_000_000,
    source: 'ws',
    raw: {},
  };
}

function settlement(ticker: string, result: 'yes' | 'no', settledTime = '2026-09-09T00:00:00Z'): RestSettlement {
  return {
    ticker,
    event_ticker: 'EVT',
    market_result: result,
    yes_count_fp: '10.00',
    yes_total_cost_dollars: '6.00',
    no_count_fp: '0.00',
    no_total_cost_dollars: '0.00',
    revenue: 1000,
    settled_time: settledTime,
    fee_cost: '0.00',
  };
}

function clientReturning(batches: RestSettlement[][]): KalshiClient & { calls: number[] } {
  const calls: number[] = [];
  let i = 0;
  return {
    calls,
    getAllSettlementsSince: async (minTs: number) => {
      calls.push(minTs);
      return batches[Math.min(i++, batches.length - 1)] ?? [];
    },
  } as unknown as KalshiClient & { calls: number[] };
}

describe('Reconciler', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('grades a win and emits betSettled', async () => {
    db.processFill(buyFill('o1', 'MKT-A'));
    const rec = new Reconciler(clientReturning([[settlement('MKT-A', 'yes')]]), db, 'Player 1', 300);
    const settled: BetRow[] = [];
    rec.on('betSettled', (b: BetRow) => settled.push(b));

    const n = await rec.runOnce();
    expect(n).toBe(1);
    expect(settled[0]!.status).toBe('settled_win');
    expect(settled[0]!.realized_pnl_micro).toBe(4_000_000); // 10.00 - 6.00
  });

  it('grades a loss', async () => {
    db.processFill(buyFill('o1', 'MKT-A'));
    const rec = new Reconciler(clientReturning([[settlement('MKT-A', 'no')]]), db, 'Player 1', 300);
    await rec.runOnce();
    expect(db.getBet('o1')!.status).toBe('settled_loss');
  });

  it('duplicate settlements across passes are no-ops', async () => {
    db.processFill(buyFill('o1', 'MKT-A'));
    const client = clientReturning([[settlement('MKT-A', 'yes')], [settlement('MKT-A', 'yes')]]);
    const rec = new Reconciler(client, db, 'Player 1', 300);
    expect(await rec.runOnce()).toBe(1);
    expect(await rec.runOnce()).toBe(0); // replay ignored
    // cursor advanced (with 60s overlap) after the first pass
    expect(client.calls[1]).toBeGreaterThan(0);
  });

  it('early-closed bets are not re-graded by the settlement', async () => {
    db.processFill(buyFill('o1', 'MKT-A'));
    db.processFill({
      ...buyFill('o1', 'MKT-A'),
      tradeId: 'sell-1',
      action: 'sell',
      yesPriceMicro: 900_000,
      sidePriceMicro: 900_000,
    });
    expect(db.getBet('o1')!.status).toBe('closed_early_win');
    const rec = new Reconciler(clientReturning([[settlement('MKT-A', 'no')]]), db, 'Player 1', 300);
    const n = await rec.runOnce();
    expect(n).toBe(0);
    expect(db.getBet('o1')!.status).toBe('closed_early_win'); // unchanged by NO result
  });

  it('unknown-ticker settlements are stored without emitting', async () => {
    const rec = new Reconciler(clientReturning([[settlement('MKT-UNKNOWN', 'yes')]]), db, 'Player 1', 300);
    const settled: BetRow[] = [];
    rec.on('betSettled', (b: BetRow) => settled.push(b));
    expect(await rec.runOnce()).toBe(0);
    expect(settled).toHaveLength(0);
    const count = db.db.prepare('SELECT COUNT(*) c FROM settlements').get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('one settlement grades multiple orders on the same market', async () => {
    db.processFill(buyFill('o1', 'MKT-A', 'yes'));
    db.processFill({ ...buyFill('o2', 'MKT-A', 'no'), tradeId: 't-o2' });
    const rec = new Reconciler(clientReturning([[settlement('MKT-A', 'yes')]]), db, 'Player 1', 300);
    expect(await rec.runOnce()).toBe(2);
    expect(db.getBet('o1')!.status).toBe('settled_win');
    expect(db.getBet('o2')!.status).toBe('settled_loss');
  });

  it('emits one passComplete per pass with the settled count', async () => {
    db.processFill(buyFill('o1', 'MKT-A'));
    db.processFill({ ...buyFill('o2', 'MKT-B'), tradeId: 't-o2b' });
    const rec = new Reconciler(
      clientReturning([[settlement('MKT-A', 'yes'), settlement('MKT-B', 'yes', '2026-09-09T00:01:00Z')]]),
      db,
      'Player 1',
      300,
    );
    const passes: number[] = [];
    rec.on('passComplete', (i: { settledCount: number }) => passes.push(i.settledCount));
    await rec.runOnce();
    expect(passes).toEqual([2]);
  });
});
