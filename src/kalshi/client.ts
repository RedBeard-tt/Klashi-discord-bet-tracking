import type { KeyObject } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildAuthHeaders, loadPrivateKey } from './sign.js';
import { log } from '../log.js';
import type {
  GetBalanceResponse,
  GetEventResponse,
  GetFillsResponse,
  GetMarketResponse,
  GetMarketsResponse,
  GetSeriesListResponse,
  GetPositionsResponse,
  GetSeriesResponse,
  GetSettlementsResponse,
  MarketPosition,
  RestFill,
  RestMarket,
  RestSettlement,
} from './types.js';

export interface KalshiClientOptions {
  restBase: string; // e.g. https://external-api.kalshi.com/trade-api/v2
  apiKeyId: string;
  privateKeyPem: string;
  maxRetries?: number;
  /** Give up on one request after this long. Default: no limit. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class KalshiApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly path: string,
  ) {
    super(`Kalshi API ${status} on ${path}: ${body.slice(0, 300)}`);
    this.name = 'KalshiApiError';
  }
}

/**
 * Read-only Kalshi REST client. Deliberately implements NO order-placement or
 * order-management endpoints (see docs/DESIGN.md - the key has no read-only scope,
 * so write capability is excluded at the code level).
 */
export class KalshiClient {
  private readonly base: string;
  private readonly basePath: string;
  private readonly key: KeyObject;
  private readonly apiKeyId: string;
  private readonly maxRetries: number;
  private readonly timeoutMs?: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KalshiClientOptions) {
    this.base = opts.restBase.replace(/\/$/, '');
    this.basePath = new URL(this.base).pathname; // /trade-api/v2
    this.key = loadPrivateKey(opts.privateKeyPem);
    this.apiKeyId = opts.apiKeyId;
    this.maxRetries = opts.maxRetries ?? 6;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async get<T>(endpoint: string, query?: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(this.base + endpoint);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const signPath = this.basePath + endpoint; // sign path from API root, no query

    let attempt = 0;
    for (;;) {
      const headers = buildAuthHeaders(this.key, this.apiKeyId, 'GET', signPath);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          headers: { ...headers, Accept: 'application/json' },
          signal: this.timeoutMs === undefined ? undefined : AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt >= this.maxRetries) throw err;
        const delay = backoffMs(attempt++);
        log.warn('kalshi request network error, retrying', { endpoint, delay, error: String(err) });
        await sleep(delay);
        continue;
      }

      if (res.ok) return (await res.json()) as T;

      const body = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        throw new KalshiApiError(res.status, body, endpoint);
      }
      const retryAfterSec = Number(res.headers.get('retry-after'));
      const delay = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : backoffMs(attempt);
      attempt++;
      log.warn('kalshi request throttled/failed, backing off', { endpoint, status: res.status, delay, attempt });
      await sleep(delay);
    }
  }

  // --- portfolio (authenticated) ---

  getBalance(): Promise<GetBalanceResponse> {
    return this.get('/portfolio/balance');
  }

  getFills(params: { ticker?: string; order_id?: string; min_ts?: number; max_ts?: number; limit?: number; cursor?: string } = {}): Promise<GetFillsResponse> {
    return this.get('/portfolio/fills', { limit: 200, ...params });
  }

  /** All fills with created ts >= minTsSec, oldest-first. */
  async getAllFillsSince(minTsSec: number): Promise<RestFill[]> {
    const out: RestFill[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.getFills({ min_ts: minTsSec, cursor });
      out.push(...page.fills);
      cursor = page.cursor || undefined;
    } while (cursor);
    return out.sort((a, b) => fillTsMs(a) - fillTsMs(b));
  }

  getSettlements(params: { min_ts?: number; max_ts?: number; ticker?: string; limit?: number; cursor?: string } = {}): Promise<GetSettlementsResponse> {
    return this.get('/portfolio/settlements', { limit: 200, ...params });
  }

  /** All settlements with settled ts >= minTsSec, oldest-first. */
  async getAllSettlementsSince(minTsSec: number): Promise<RestSettlement[]> {
    const out: RestSettlement[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.getSettlements({ min_ts: minTsSec, cursor });
      out.push(...page.settlements);
      cursor = page.cursor || undefined;
    } while (cursor);
    return out.sort((a, b) => Date.parse(a.settled_time) - Date.parse(b.settled_time));
  }

  getPositions(
    params: { count_filter?: string; ticker?: string; event_ticker?: string; limit?: number; cursor?: string } = {},
  ): Promise<GetPositionsResponse> {
    return this.get('/portfolio/positions', { limit: 200, ...params });
  }

  /**
   * All market positions currently held, following the cursor until it empties.
   * `count_filter=position` restricts the response to markets with a non-zero
   * position (i.e. actual open exposure, not merely traded-then-flat markets).
   */
  async getAllMarketPositions(): Promise<MarketPosition[]> {
    const out: MarketPosition[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.getPositions({ count_filter: 'position', cursor });
      out.push(...(page.market_positions ?? []));
      cursor = page.cursor || undefined;
    } while (cursor);
    return out;
  }

  // --- market data (public, but sent over the same authenticated client) ---

  getMarket(ticker: string): Promise<GetMarketResponse> {
    return this.get(`/markets/${encodeURIComponent(ticker)}`);
  }

  /**
   * Live GET /markets?tickers= for a handful of component legs. Chunked so a
   * long parlay stays inside a normal query string. Read-only.
   */
  async getMarketsByTickers(tickers: string[]): Promise<RestMarket[]> {
    const unique = [...new Set(tickers.map((ticker) => ticker.trim()).filter(Boolean))];
    const out: RestMarket[] = [];
    for (let i = 0; i < unique.length; i += 20) {
      const chunk = unique.slice(i, i + 20);
      const page = await this.get<GetMarketsResponse>('/markets', { tickers: chunk.join(',') });
      out.push(...(page.markets ?? []));
    }
    return out;
  }

  getEvent(eventTicker: string): Promise<GetEventResponse> {
    return this.get(`/events/${encodeURIComponent(eventTicker)}`);
  }

  getSeries(seriesTicker: string): Promise<GetSeriesResponse> {
    return this.get(`/series/${encodeURIComponent(seriesTicker)}`);
  }

  getSeriesList(params: { category?: string; tags?: string; limit?: number; cursor?: string } = {}): Promise<GetSeriesListResponse> {
    return this.get('/series/', { limit: 200, ...params });
  }
}

export function fillTsMs(f: RestFill): number {
  if (f.created_time) {
    const t = Date.parse(f.created_time);
    if (Number.isFinite(t)) return t;
  }
  if (typeof f.ts === 'number') return f.ts * 1000;
  throw new Error(`fill ${f.trade_id ?? f.fill_id ?? '?'} has no parseable timestamp`);
}

function backoffMs(attempt: number): number {
  const base = Math.min(1000 * 2 ** attempt, 60_000);
  return Math.round(base / 2 + Math.random() * (base / 2));
}
