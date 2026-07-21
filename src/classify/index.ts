import type { KalshiClient } from '../kalshi/client.js';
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
}

/** Persistence hooks implemented by the DB layer (src/db). */
export interface MarketCache {
  getMarketInfo(marketTicker: string): MarketInfo | undefined;
  saveMarketInfo(info: MarketInfo): void;
}

/**
 * Resolves market_ticker -> event -> series and derives the sport.
 * Chain and precedence are grounded in docs/sport-mapping-evidence.json:
 * tags (94% coverage) > series ticker prefix > category gate > "Other Sports".
 * Results are cached in SQLite; each ticker hits the REST API once, ever.
 */
export class Classifier {
  constructor(
    private readonly client: ClassifierClient,
    private readonly cache: MarketCache,
  ) {}

  async classifyMarket(marketTicker: string): Promise<MarketInfo> {
    const cached = this.cache.getMarketInfo(marketTicker);
    if (cached) return cached;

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

  private async resolve(marketTicker: string): Promise<MarketInfo> {
    const { market } = await this.client.getMarket(marketTicker);
    const { event } = await this.client.getEvent(market.event_ticker);
    const { series } = await this.client.getSeries(event.series_ticker);

    const category = series.category ?? market.category ?? '';
    const isSport = category.toLowerCase() === SPORTS_CATEGORY;

    let sport: string;
    let source: SportSource;
    const fromTags = sportFromTags(series.tags);
    const fromPrefix = fromTags ? null : sportFromTickerPrefix(series.ticker);
    if (fromTags) {
      sport = fromTags;
      source = 'tags';
    } else if (fromPrefix) {
      sport = fromPrefix;
      source = 'ticker-prefix';
    } else if (isSport) {
      sport = FALLBACK_SPORT;
      source = 'fallback';
    } else {
      sport = category || NON_SPORT_LABEL;
      source = 'category';
    }

    return {
      marketTicker,
      eventTicker: market.event_ticker,
      seriesTicker: event.series_ticker,
      // Keep title and side subtitles separate so embeds can show the question
      // plus the strike/line (yes_sub_title is often "Over 7.5 runs scored").
      marketTitle: market.title ?? undefined,
      yesSubTitle: market.yes_sub_title ?? undefined,
      noSubTitle: market.no_sub_title ?? undefined,
      eventTitle: event.title ?? undefined,
      seriesTitle: series.title,
      category,
      tags: series.tags,
      // A recognizable sport implies a sports market even if the category gate
      // missed (e.g. category renamed); keep isSport consistent with sport.
      isSport: isSport || fromTags !== null || fromPrefix !== null,
      sport,
      source,
    };
  }
}
