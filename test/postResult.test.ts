import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketInfo } from '../src/classify/index.js';
import type { BetRow, BetTrackerDb } from '../src/db/index.js';
import type { DiscordMessage } from '../src/discord/embeds.js';
import { FALLBACK_DOTS } from '../src/discord/pickDots.js';
import { postResult, type PostResultDeps } from '../src/postResult.js';

const bet: BetRow = {
  order_id: 'o1', user_name: 'TJ', market_ticker: 'KXMVE-1', side: 'yes', qty_cc: 1000, open_qty_cc: 0,
  cost_micro: 1_000_000, fees_micro: 0, realized_pnl_micro: 9_000_000, status: 'settled_win', first_fill_ts_ms: 1,
  last_fill_ts_ms: 1, posted_at: 1, result_posted_at: null, settled_at: 1, created_at: 1,
};
const market: MarketInfo = {
  marketTicker: 'KXMVE-1', sport: 'Other Sports', isSport: true, source: 'fallback',
  comboLegs: [
    { side: 'yes', text: 'Leg A', marketTicker: 'LEG-A' },
    { side: 'no', text: 'Leg B', marketTicker: 'LEG-B' },
  ],
};
const down = async () => {
  throw new Error('Kalshi is down');
};

describe('postResult on a won parlay', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => error.mockRestore());

  it.each<[string, PostResultDeps['client']]>([
    ['there is no client', undefined],
    ['the parlay cannot be read', { getMarket: down, getMarketsByTickers: down }],
    ['the legs cannot be read', { getMarket: async () => ({ market: { ticker: 'KXMVE-1' } }) as any, getMarketsByTickers: down }],
  ])('still posts, with gray dots, when %s', async (_label, client) => {
    const posts: DiscordMessage[] = [];
    const markResultPosted = vi.fn();
    const db = { claimResultPost: () => true, releaseResultPost: vi.fn(), markResultPosted } as unknown as BetTrackerDb;
    const poster = { post: async (message: DiscordMessage) => String(posts.push(message)) };
    const classifier = { classifyMarket: async () => market };

    expect(await postResult({ db, poster, classifier, client, dots: FALLBACK_DOTS }, bet)).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.embeds![0]!.title).toBe('TJ won +$9.00');
    expect(posts[0]!.embeds![0]!.description).toBe(`${FALLBACK_DOTS.open} **YES** · Leg A\n${FALLBACK_DOTS.open} **NO** · Leg B`);
    expect(markResultPosted).toHaveBeenCalledWith('o1');
    expect(error).toHaveBeenCalled();
  });
});
