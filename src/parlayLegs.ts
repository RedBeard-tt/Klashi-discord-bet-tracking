import type { ComboLeg, MarketInfo } from './classify/index.js';
import { isMveTicker } from './classify/index.js';
import type { BetRow } from './db/index.js';
import type { MveSelectedLeg } from './kalshi/types.js';
import { MICRO_PER_DOLLAR, parseDollarsToMicro } from './money.js';

/** A settled parlay leg either paid the picked side in full or paid nothing. */
export type LegMark = 'hit' | 'miss';

/**
 * Payout of the picked side in micro-dollars. Null when the YES settlement
 * value is missing or cannot be parsed as a dollar string.
 */
export function pickedSidePayoutMicro(side: 'yes' | 'no', yesSettlementValueDollars: unknown): number | null {
  if (typeof yesSettlementValueDollars !== 'string' || yesSettlementValueDollars.trim() === '') return null;
  let yesMicro: number;
  try {
    yesMicro = parseDollarsToMicro(yesSettlementValueDollars);
  } catch {
    return null;
  }
  return side === 'yes' ? yesMicro : MICRO_PER_DOLLAR - yesMicro;
}

/**
 * Hit when the picked side paid exactly $1, miss when it paid exactly $0.
 * A void, a partial, or an unreadable value stays unmarked.
 */
export function legMark(side: 'yes' | 'no', yesSettlementValueDollars: unknown): LegMark | null {
  const payout = pickedSidePayoutMicro(side, yesSettlementValueDollars);
  if (payout === 0) return 'miss';
  if (payout === MICRO_PER_DOLLAR) return 'hit';
  return null;
}

/** Channel loss cards mark parlay legs. Wins, voids, and early closes do not. */
export function isParlayLoss(bet: Pick<BetRow, 'status' | 'market_ticker'>, market: MarketInfo | undefined): boolean {
  if (bet.status !== 'settled_loss') return false;
  if ((market?.comboLegs?.length ?? 0) >= 2) return true;
  return isMveTicker(bet.market_ticker);
}

/**
 * Join a fresh `mve_selected_legs` payload to the stored combo legs on
 * `marketTicker`. One entry per stored leg, in stored order. A leg with no
 * ticker, no match, or an unclear settlement value is null.
 */
export function marksForStoredLegs(
  stored: ComboLeg[] | undefined,
  freshLegs: MveSelectedLeg[] | undefined,
): Array<LegMark | null> | undefined {
  if (!stored || stored.length < 2) return undefined;
  const byTicker = new Map<string, MveSelectedLeg>();
  for (const leg of freshLegs ?? []) {
    const ticker = leg.market_ticker?.trim();
    if (ticker) byTicker.set(ticker, leg);
  }
  return stored.map((leg) => {
    const ticker = leg.marketTicker?.trim();
    if (!ticker) return null;
    const fresh = byTicker.get(ticker);
    if (!fresh) return null;
    return legMark(leg.side, fresh.yes_settlement_value_dollars);
  });
}

export function anyLegMark(marks: Array<LegMark | null> | undefined): boolean {
  return Boolean(marks?.some((mark) => mark !== null));
}
