import type { ComboLeg, MarketInfo } from './classify/index.js';
import { isMveTicker } from './classify/index.js';
import type { BetRow } from './db/index.js';
import type { MveSelectedLeg, RestMarket } from './kalshi/types.js';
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
 * A void, a partial, or an unreadable value is null, which the card shows as a gray dot.
 */
export function legMark(side: 'yes' | 'no', yesSettlementValueDollars: unknown): LegMark | null {
  const payout = pickedSidePayoutMicro(side, yesSettlementValueDollars);
  if (payout === 0) return 'miss';
  if (payout === MICRO_PER_DOLLAR) return 'hit';
  return null;
}

/** Result cards fill in each parlay leg on a win or a loss. Voids and early closes do not. */
export function isSettledParlay(bet: Pick<BetRow, 'status' | 'market_ticker'>, market: MarketInfo | undefined): boolean {
  if (bet.status !== 'settled_win' && bet.status !== 'settled_loss') return false;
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

function nonemptyDollar(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * YES payout of one component market. Prefer `settlement_value_dollars`.
 * A yes/no `result` maps to $1 / $0 when the dollar field is still empty.
 * Anything else stays unread.
 */
export function yesSettlementDollarsFromComponent(market: Pick<RestMarket, 'settlement_value_dollars' | 'result'>): string | null {
  const dollars = nonemptyDollar(market.settlement_value_dollars);
  if (dollars) return dollars;
  const result = String(market.result ?? '').toLowerCase();
  if (result === 'yes') return '1';
  if (result === 'no') return '0';
  return null;
}

/**
 * Tickers whose parlay-leg payload still has no YES settlement value.
 * Live `GET /markets/{parlay}` currently omits `yes_settlement_value_dollars`
 * even after the combo is finalized, so those tickers are read from the
 * component markets.
 */
export function tickersMissingSettlement(
  stored: ComboLeg[] | undefined,
  freshLegs: MveSelectedLeg[] | undefined,
): string[] {
  const byTicker = new Map<string, MveSelectedLeg>();
  for (const leg of freshLegs ?? []) {
    const ticker = leg.market_ticker?.trim();
    if (ticker) byTicker.set(ticker, leg);
  }
  const missing: string[] = [];
  const seen = new Set<string>();
  const consider = (ticker: string | undefined, value: unknown) => {
    const id = ticker?.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    if (!nonemptyDollar(value)) missing.push(id);
  };
  if (stored && stored.length >= 2) {
    for (const leg of stored) consider(leg.marketTicker, byTicker.get(leg.marketTicker?.trim() ?? '')?.yes_settlement_value_dollars);
    return missing;
  }
  for (const leg of freshLegs ?? []) consider(leg.market_ticker, leg.yes_settlement_value_dollars);
  return missing;
}

/**
 * Copy each component market's YES settlement onto the matching parlay leg
 * when the parlay payload left that value empty. Does not overwrite a value
 * the parlay read already returned.
 */
export function withComponentSettlements(
  freshLegs: MveSelectedLeg[] | undefined,
  components: Array<Pick<RestMarket, 'ticker' | 'settlement_value_dollars' | 'result'>>,
): MveSelectedLeg[] {
  const byTicker = new Map<string, Pick<RestMarket, 'ticker' | 'settlement_value_dollars' | 'result'>>();
  for (const market of components) {
    const ticker = market.ticker?.trim();
    if (ticker) byTicker.set(ticker, market);
  }
  return (freshLegs ?? []).map((leg) => {
    if (nonemptyDollar(leg.yes_settlement_value_dollars)) return leg;
    const ticker = leg.market_ticker?.trim();
    if (!ticker) return leg;
    const component = byTicker.get(ticker);
    if (!component) return leg;
    const value = yesSettlementDollarsFromComponent(component);
    if (value == null) return leg;
    return { ...leg, yes_settlement_value_dollars: value };
  });
}

/** Stored combo legs as a fresh-leg list, used when the parlay payload has none. */
export function legsFromStored(stored: ComboLeg[] | undefined): MveSelectedLeg[] {
  return (stored ?? [])
    .filter((leg) => leg.marketTicker?.trim())
    .map((leg) => ({ market_ticker: leg.marketTicker, side: leg.side }));
}
