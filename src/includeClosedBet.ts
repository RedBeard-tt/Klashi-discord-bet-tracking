import type { BetTrackerDb } from './db/index.js';
import type { KalshiClient } from './kalshi/client.js';
import { normalizeRestFill } from './kalshi/normalize.js';
import type { NormalizedFill, RestSettlement } from './kalshi/types.js';

export interface ClosedMarket {
  settlement: RestSettlement;
  fills: NormalizedFill[];
}

export interface ClosedMarkets {
  /** Every market the user held at settlement in the window, tracked or not. */
  settledTickers: Set<string>;
  /** The ones with no bet stored, with the fills that explain them. */
  untracked: ClosedMarket[];
}

/** Markets a user held when they settled, between two unix seconds. Reads only. */
export async function findClosedMarkets(
  client: Pick<KalshiClient, 'getAllSettlementsSince' | 'getFills'>,
  db: BetTrackerDb,
  userName: string,
  sinceSec: number,
  untilSec: number,
): Promise<ClosedMarkets> {
  const settledTickers = new Set<string>();
  const untracked: ClosedMarket[] = [];
  for (const settlement of await client.getAllSettlementsSince(sinceSec)) {
    const { ticker } = settlement;
    if (!(Date.parse(settlement.settled_time) < untilSec * 1000)) continue; // the tracker grades the rest
    if (Number(settlement.yes_count_fp) === 0 && Number(settlement.no_count_fp) === 0) continue;
    if (settledTickers.has(ticker)) continue;
    settledTickers.add(ticker);
    if (db.hasBetOn(userName, ticker)) continue;

    const fills: NormalizedFill[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.getFills({ ticker, cursor });
      fills.push(...page.fills.map((f) => normalizeRestFill(f, userName)));
      cursor = page.cursor || undefined;
    } while (cursor);
    untracked.push({ settlement, fills });
  }
  return { settledTickers, untracked };
}
