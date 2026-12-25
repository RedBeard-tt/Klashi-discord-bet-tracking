/** Wire types transcribed from .cursor/skills/kalshi-docs (do not guess fields). */

export type MarketSide = 'yes' | 'no';
export type OrderAction = 'buy' | 'sell';

/** WS `fill` channel message payload (websockets/user-fills.md). */
export interface WsFillMsg {
  trade_id: string;
  order_id: string;
  market_ticker: string;
  is_taker: boolean;
  side: MarketSide;
  yes_price_dollars: string;
  count_fp: string;
  fee_cost: string;
  action: OrderAction;
  ts: number; // seconds, deprecated
  ts_ms: number;
  client_order_id?: string;
  post_position_fp: string;
  purchased_side: MarketSide;
  outcome_side?: MarketSide;
  book_side?: 'bid' | 'ask';
  subaccount?: number;
}

/** REST GET /portfolio/fills item (api-reference/portfolio/get-fills.md). */
export interface RestFill {
  fill_id: string;
  trade_id: string;
  order_id: string;
  ticker: string;
  market_ticker: string;
  side: MarketSide; // deprecated but present; canonical for this app
  action: OrderAction; // deprecated but present; canonical for this app
  outcome_side: MarketSide;
  book_side: 'bid' | 'ask';
  count_fp: string;
  yes_price_dollars: string;
  no_price_dollars: string;
  is_taker: boolean;
  created_time?: string; // ISO date-time
  fee_cost: string;
  ts?: number; // unix seconds (legacy)
}

export interface GetFillsResponse {
  fills: RestFill[];
  cursor: string;
}

/** REST GET /portfolio/settlements item (api-reference/portfolio/get-settlements.md). */
export interface RestSettlement {
  ticker: string;
  event_ticker: string;
  market_result: 'yes' | 'no' | 'scalar';
  yes_count_fp: string;
  yes_total_cost_dollars: string;
  no_count_fp: string;
  no_total_cost_dollars: string;
  revenue: number; // cents
  settled_time: string; // ISO date-time
  fee_cost: string;
  value?: number | null; // payout of a single yes contract in cents (scalar)
}

export interface GetSettlementsResponse {
  settlements: RestSettlement[];
  cursor?: string;
}

/**
 * REST GET /portfolio/positions market position item
 * (api-reference/portfolio/get-positions.md). `position_fp` is SIGNED: positive =
 * YES contracts held, negative = NO contracts held. Dollar fields are fixed-point
 * strings; `market_exposure_dollars` is the cost of the aggregate position.
 */
export interface MarketPosition {
  ticker: string;
  total_traded_dollars: string;
  position_fp: string;
  market_exposure_dollars: string;
  realized_pnl_dollars: string;
  fees_paid_dollars: string;
  last_updated_ts: string;
}

export interface GetPositionsResponse {
  cursor?: string;
  market_positions: MarketPosition[];
  event_positions: unknown[];
}

/** One selected market inside a multivariate (combo/parlay) contract. */
export interface MveSelectedLeg {
  event_ticker?: string;
  market_ticker?: string;
  side?: string;
  /**
   * YES payout of this leg, as a dollar string.
   * @unrecorded Kalshi documents it, but 0 of 7,238 legs on settled combos had it (2026-12-24).
   * Read the leg's own market instead: see tickersMissingSettlement in src/parlayLegs.ts.
   */
  yes_settlement_value_dollars?: string | null;
}

/** Subset of GET /markets/{ticker} response we need. */
export interface RestMarket {
  ticker: string;
  event_ticker: string;
  title?: string;
  yes_sub_title?: string;
  no_sub_title?: string;
  rules_primary?: string;
  result?: string;
  /** YES payout of this market, as a dollar string. Present after determination. */
  settlement_value_dollars?: string | null;
  mve_collection_ticker?: string;
  mve_selected_legs?: MveSelectedLeg[];
}

export interface GetMarketResponse {
  market: RestMarket;
}

/** Subset of GET /markets response we need. */
export interface GetMarketsResponse {
  markets: RestMarket[];
  cursor?: string;
}

/** Subset of GET /events/{event_ticker} response we need. */
export interface RestEvent {
  event_ticker: string;
  series_ticker: string;
  title?: string;
  sub_title?: string;
  category?: string;
  product_metadata?: { competition?: string; competition_scope?: string } | null;
}

export interface GetEventResponse {
  event: RestEvent;
  markets?: RestMarket[];
}

/** GET /series/{series_ticker} (api-reference/market/get-series.md). */
export interface RestSeries {
  ticker: string;
  frequency?: string;
  title: string;
  category: string;
  tags: string[] | null;
}

export interface GetSeriesResponse {
  series: RestSeries;
}

export interface GetSeriesListResponse {
  series: RestSeries[];
  cursor?: string;
}

export interface GetBalanceResponse {
  balance: number; // cents
  [k: string]: unknown;
}

/** Normalized internal fill used by the pipeline (WS and REST map into this). */
export interface NormalizedFill {
  userName: string;
  tradeId: string;
  orderId: string;
  marketTicker: string;
  action: OrderAction;
  side: MarketSide;
  countCc: number;
  yesPriceMicro: number;
  sidePriceMicro: number;
  feeMicro: number;
  tsMs: number;
  source: 'ws' | 'backfill';
  raw: unknown;
}
