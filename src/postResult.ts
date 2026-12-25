import type { Classifier, MarketInfo } from './classify/index.js';
import type { BetRow, BetTrackerDb } from './db/index.js';
import { settlementEmbed } from './discord/embeds.js';
import type { LegIcons } from './discord/legIcons.js';
import type { DiscordPoster } from './discord/poster.js';
import type { KalshiClient } from './kalshi/client.js';
import { userLog } from './log.js';
import {
  anyLegMark,
  isParlayLoss,
  legsFromStored,
  marksForStoredLegs,
  tickersMissingSettlement,
  withComponentSettlements,
  type LegMark,
} from './parlayLegs.js';

export interface PostResultDeps {
  db: BetTrackerDb;
  classifier: Pick<Classifier, 'classifyMarket'>;
  poster: Pick<DiscordPoster, 'post'>;
  legIcons: LegIcons;
  /** The bettor's own client. Without one, a lost parlay posts with no leg marks. */
  client?: Pick<KalshiClient, 'getMarket' | 'getMarketsByTickers'>;
}

/**
 * Post a finished bet's win/loss card once. False when another caller has it, it already
 * went out, or Discord refused it. A refused one is left for the next boot to retry.
 */
export async function postResult(deps: PostResultDeps, bet: BetRow): Promise<boolean> {
  const { db, classifier, poster, legIcons } = deps;
  if (!db.claimResultPost(bet.order_id)) return false;
  try {
    const market = await classifier.classifyMarket(bet.market_ticker);
    const marks = await parlayLossMarks(deps.client, bet, market);
    const id = await poster.post(settlementEmbed(bet, market, marks, legIcons));
    if (id === null) {
      db.releaseResultPost(bet.order_id);
      userLog(bet.user_name).error('settlement post was not accepted', { orderId: bet.order_id });
      return false;
    }
    db.markResultPosted(bet.order_id);
    return true;
  } catch (err) {
    db.releaseResultPost(bet.order_id);
    throw err;
  }
}

/**
 * Fresh GET of the parlay ticker so a settled loss can mark each pick.
 * Live combo payloads omit each leg's settlement value, so a missing value
 * is filled from the component markets. A failed read is logged and the
 * unmarked card still posts. Nothing is written back to the market cache.
 */
async function parlayLossMarks(
  client: PostResultDeps['client'],
  bet: BetRow,
  market: MarketInfo,
): Promise<Array<LegMark | null> | undefined> {
  if (!isParlayLoss(bet, market)) return undefined;
  const log = userLog(bet.user_name);
  if (!client) {
    log.error(`parlay leg results skipped, no live Kalshi client for ${bet.market_ticker}`, { orderId: bet.order_id });
    return undefined;
  }
  try {
    const { market: fresh } = await client.getMarket(bet.market_ticker);
    let legs = fresh.mve_selected_legs?.length ? fresh.mve_selected_legs : legsFromStored(market.comboLegs);
    const missing = tickersMissingSettlement(market.comboLegs, legs);
    if (missing.length > 0) {
      try {
        legs = withComponentSettlements(legs, await client.getMarketsByTickers(missing));
      } catch (err) {
        log.error(`parlay leg component results failed for ${bet.market_ticker}`, { orderId: bet.order_id, error: String(err) });
      }
    }
    const marks = marksForStoredLegs(market.comboLegs, legs);
    return anyLegMark(marks) ? marks : undefined;
  } catch (err) {
    log.error(`parlay leg results failed for ${bet.market_ticker}`, { orderId: bet.order_id, error: String(err) });
    return undefined;
  }
}
