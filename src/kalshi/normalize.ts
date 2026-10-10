import { MICRO_PER_DOLLAR, parseCountToCc, parseDollarsToMicro } from '../money.js';
import { fillTsMs } from './client.js';
import type { MarketSide, NormalizedFill, RestFill, WsFillMsg } from './types.js';

function opposite(side: MarketSide): MarketSide {
  return side === 'yes' ? 'no' : 'yes';
}

/**
 * The side actually traded (bought or sold). Prefers the explicit legacy `side`
 * field; falls back to deriving from action+outcome_side (buy-yes/sell-no => outcome
 * 'yes', so for sells the traded side is the opposite of the outcome side).
 */
function tradedSide(action: 'buy' | 'sell', side?: MarketSide, outcomeSide?: MarketSide): MarketSide {
  if (side) return side;
  if (outcomeSide) return action === 'buy' ? outcomeSide : opposite(outcomeSide);
  throw new Error('Fill has neither side nor outcome_side');
}

function sidePriceMicro(side: MarketSide, yesPriceMicro: number): number {
  if (yesPriceMicro < 0 || yesPriceMicro > MICRO_PER_DOLLAR) {
    throw new Error(`yes_price out of range: ${yesPriceMicro} µ$`);
  }
  return side === 'yes' ? yesPriceMicro : MICRO_PER_DOLLAR - yesPriceMicro;
}

export function normalizeWsFill(msg: WsFillMsg, userName: string): NormalizedFill {
  const side = tradedSide(msg.action, msg.side ?? msg.purchased_side, msg.outcome_side);
  const yesPriceMicro = parseDollarsToMicro(msg.yes_price_dollars);
  return {
    userName,
    tradeId: msg.trade_id,
    orderId: msg.order_id,
    marketTicker: msg.market_ticker,
    action: msg.action,
    side,
    countCc: parseCountToCc(msg.count_fp),
    yesPriceMicro,
    sidePriceMicro: sidePriceMicro(side, yesPriceMicro),
    feeMicro: parseDollarsToMicro(msg.fee_cost),
    tsMs: msg.ts_ms,
    source: 'ws',
    raw: msg,
  };
}

export function normalizeRestFill(f: RestFill, userName: string): NormalizedFill {
  const side = tradedSide(f.action, f.side, f.outcome_side);
  const yesPriceMicro = parseDollarsToMicro(f.yes_price_dollars);
  return {
    userName,
    tradeId: f.trade_id || f.fill_id,
    orderId: f.order_id,
    marketTicker: f.market_ticker || f.ticker,
    action: f.action,
    side,
    countCc: parseCountToCc(f.count_fp),
    yesPriceMicro,
    sidePriceMicro: sidePriceMicro(side, yesPriceMicro),
    feeMicro: parseDollarsToMicro(f.fee_cost),
    tsMs: fillTsMs(f),
    source: 'backfill',
    raw: f,
  };
}
