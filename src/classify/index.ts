import type { KalshiClient } from '../kalshi/client.js';
import type { MveSelectedLeg, RestEvent, RestMarket, RestSeries } from '../kalshi/types.js';
import { log } from '../log.js';
import {
  FALLBACK_SPORT,
  NON_SPORT_LABEL,
  SPORTS_CATEGORY,
  sportFromTags,
  sportFromTickerPrefix,
} from './sportMap.js';

export type SportSource = 'tags' | 'ticker-prefix' | 'category' | 'fallback';

/**
 * Subset of KalshiClient the classifier needs. Kept minimal so the orchestrator can
 * supply a lazy client that resolves to whichever user pipeline is active (and
 * throws when there are zero users, making classifyMarket fall back to ticker-only).
 */
export type ClassifierClient = Pick<KalshiClient, 'getMarket' | 'getEvent' | 'getSeries'>;

export interface Classification {
  sport: string;
  isSport: boolean;
  source: SportSource;
}

/** One pick inside a multivariate combo/parlay market. */
export interface ComboLeg {
  side: 'yes' | 'no';
  text: string;
  marketTicker?: string;
}

export interface MarketInfo extends Classification {
  marketTicker: string;
  eventTicker?: string;
  seriesTicker?: string;
  marketTitle?: string;
  /** Kalshi YES-side subtitle — often the strike/line (e.g. "Over 7.5 runs scored"). */
  yesSubTitle?: string;
  /** Kalshi NO-side subtitle — often the same strike text on sports markets. */
  noSubTitle?: string;
  eventTitle?: string;
  seriesTitle?: string;
  category?: string;
  tags?: string[] | null;
  /**
   * Structured combo legs from `mve_selected_legs`. Always an array after a successful
   * resolve (empty when the market is not a combo) so the cache can tell "never fetched"
   * (undefined, pre-migration rows) from "fetched, no legs".
   */
  comboLegs?: ComboLeg[];
}

/** Persistence hooks implemented by the DB layer (src/db). */
export interface MarketCache {
  getMarketInfo(marketTicker: string): MarketInfo | undefined;
  saveMarketInfo(info: MarketInfo): void;
}

export function isMveTicker(ticker: string): boolean {
  return ticker.toUpperCase().startsWith('KXMVE');
}

function asSide(value: unknown): 'yes' | 'no' | null {
  const s = String(value ?? '').toLowerCase();
  return s === 'yes' || s === 'no' ? s : null;
}

function nonempty(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t : undefined;
}

/** Human-readable label for a combo leg. Prefer the YES proposition, matching old packed titles. */
function legText(market: RestMarket): string {
  return nonempty(market.yes_sub_title) || nonempty(market.title) || nonempty(market.no_sub_title) || market.ticker;
}

/**
 * Resolves market_ticker -> event -> series and derives the sport.
 * Chain and precedence are grounded in docs/sport-mapping-evidence.json:
 * tags (94% coverage) > series ticker prefix > category gate > "Other Sports".
 * Results are cached in SQLite; each ticker hits the REST API once, ever.
 *
 * Multivariate combo markets keep the GET /markets payload even when event/series
 * lookup fails, and expand `mve_selected_legs` into readable per-leg titles.
 */
export class Classifier {
  constructor(
    private readonly client: ClassifierClient,
    private readonly cache: MarketCache,
  ) {}

  async classifyMarket(marketTicker: string): Promise<MarketInfo> {
    const cached = this.cache.getMarketInfo(marketTicker);
    if (cached && !this.staleComboCache(cached)) return cached;

    let info: MarketInfo;
    try {
      info = await this.resolve(marketTicker);
    } catch (err) {
      // Do NOT cache failures - retry on the next fill. Treat as sports so the
      // bet still posts (never drop a bet because metadata was unavailable).
      log.warn('classification failed, using uncached fallback', { marketTicker, error: String(err) });
      return { marketTicker, sport: FALLBACK_SPORT, isSport: true, source: 'fallback' };
    }
    this.cache.saveMarketInfo(info);
    return info;
  }

  /**
   * Pre-migration MVE rows were cached without comboLegs (and often without titles,
   * once Kalshi deprecated market.title). Re-fetch those once; after a successful
   * resolve comboLegs is always an array, so this does not loop.
   */
  private staleComboCache(cached: MarketInfo): boolean {
    return isMveTicker(cached.marketTicker) && cached.comboLegs === undefined;
  }

  private async resolve(marketTicker: string): Promise<MarketInfo> {
    const { market } = await this.client.getMarket(marketTicker);

    let event: RestEvent | undefined;
    let series: RestSeries | undefined;
    try {
      ({ event } = await this.client.getEvent(market.event_ticker));
      ({ series } = await this.client.getSeries(event.series_ticker));
    } catch (err) {
      // Combo/sharded events often 404 on GET /events or GET /series. Keep the
      // market (and its mve_selected_legs) so Discord can still name the picks.
      log.warn('event/series lookup failed, continuing with market', {
        marketTicker,
        eventTicker: market.event_ticker,
        error: String(err),
      });
    }

    const category = series?.category ?? market.category ?? '';
    const isSportCategory = category.toLowerCase() === SPORTS_CATEGORY;

    let sport: string;
    let source: SportSource;
    const fromTags = sportFromTags(series?.tags);
    const fromPrefix = fromTags ? null : sportFromTickerPrefix(series?.ticker ?? marketTicker);
    if (fromTags) {
      sport = fromTags;
      source = 'tags';
    } else if (fromPrefix) {
      sport = fromPrefix;
      source = 'ticker-prefix';
    } else if (!series || isSportCategory) {
      // No series metadata (common for sharded combos) or a sports category
      // with no tag/prefix: keep posting, label Other Sports.
      sport = FALLBACK_SPORT;
      source = 'fallback';
    } else {
      sport = category || NON_SPORT_LABEL;
      source = 'category';
    }

    const rawLegs = Array.isArray(market.mve_selected_legs) ? market.mve_selected_legs : [];
    const comboLegs = rawLegs.length >= 2 ? await this.resolveComboLegs(rawLegs) : [];

    return {
      marketTicker,
      eventTicker: market.event_ticker,
      seriesTicker: event?.series_ticker,
      // Keep title and side subtitles separate so embeds can show the question
      // plus the strike/line (yes_sub_title is often "Over 7.5 runs scored").
      marketTitle: nonempty(market.title),
      yesSubTitle: nonempty(market.yes_sub_title),
      noSubTitle: nonempty(market.no_sub_title),
      eventTitle: nonempty(event?.title),
      seriesTitle: series?.title,
      category,
      tags: series?.tags ?? null,
      comboLegs,
      // A recognizable sport implies a sports market even if the category gate
      // missed (e.g. category renamed); keep isSport consistent with sport.
      isSport: isSportCategory || fromTags !== null || fromPrefix !== null || !series,
      sport,
      source,
    };
  }

  private async resolveComboLegs(legs: MveSelectedLeg[]): Promise<ComboLeg[]> {
    const resolved = await Promise.all(
      legs.map(async (leg): Promise<ComboLeg | null> => {
        const side = asSide(leg.side);
        const ticker = nonempty(leg.market_ticker);
        if (!side || !ticker) return null;
        try {
          const { market } = await this.client.getMarket(ticker);
          return { side, text: legText(market), marketTicker: ticker };
        } catch (err) {
          log.warn('combo leg lookup failed', { ticker, error: String(err) });
          return { side, text: ticker, marketTicker: ticker };
        }
      }),
    );
    return resolved.filter((l): l is ComboLeg => l !== null);
  }
}
