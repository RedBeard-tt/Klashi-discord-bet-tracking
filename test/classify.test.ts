import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Classifier, parlayRetryDelayMs, type MarketCache, type MarketInfo } from '../src/classify/index.js';
import { sportFromTags, sportFromTickerPrefix } from '../src/classify/sportMap.js';
import type { KalshiClient } from '../src/kalshi/client.js';

interface EvidenceSeries {
  ticker: string;
  title: string;
  category: string;
  tags: string[] | null;
}
const evidence = JSON.parse(readFileSync('docs/sport-mapping-evidence.json', 'utf8')) as {
  series: EvidenceSeries[];
};

describe('sportMap against real exchange evidence', () => {
  it('labels 10+ real series across 4+ sports via tags', () => {
    const expectations: Record<string, string> = {
      Soccer: 'Soccer',
      Basketball: 'Basketball',
      Football: 'Football',
      Baseball: 'Baseball',
      Tennis: 'Tennis',
      Golf: 'Golf',
      Hockey: 'Hockey',
      MMA: 'MMA',
      Boxing: 'Boxing',
      Cricket: 'Cricket',
    };
    let checked = 0;
    const sportsSeen = new Set<string>();
    for (const [tag, want] of Object.entries(expectations)) {
      const sample = evidence.series.find((s) => s.tags?.length === 1 && s.tags[0] === tag);
      expect(sample, `no evidence series with tag ${tag}`).toBeDefined();
      expect(sportFromTags(sample!.tags)).toBe(want);
      checked++;
      sportsSeen.add(want);
    }
    expect(checked).toBeGreaterThanOrEqual(10);
    expect(sportsSeen.size).toBeGreaterThanOrEqual(4);
  });

  it('resolves multi-tag series by priority (specific sport over Olympics/Music)', () => {
    expect(sportFromTags(['Hockey', 'Olympics'])).toBe('Hockey');
    expect(sportFromTags(['Music', 'Soccer'])).toBe('Soccer');
    expect(sportFromTags(['Golf', 'Tennis'])).toBe('Tennis'); // priority list order wins, not tag order
  });

  it('covers untagged real series via ticker prefixes', () => {
    // Real untagged series from evidence should mostly resolve via prefix
    const untagged = evidence.series.filter((s) => !s.tags || s.tags.length === 0);
    expect(untagged.length).toBeGreaterThan(0);
    expect(sportFromTickerPrefix('KXNFLWINS')).toBe('Football');
    expect(sportFromTickerPrefix('KXNBADRAFT')).toBe('Basketball');
    expect(sportFromTickerPrefix('KXMLBWINS')).toBe('Baseball');
    expect(sportFromTickerPrefix('KXUCLWINNER')).toBe('Soccer');
    expect(sportFromTickerPrefix('KXTOTALLYUNKNOWN')).toBeNull();
  });
});

function memoryCache(): MarketCache & { store: Map<string, MarketInfo> } {
  const store = new Map<string, MarketInfo>();
  return {
    store,
    getMarketInfo: (t) => store.get(t),
    saveMarketInfo: (i) => void store.set(i.marketTicker, i),
  };
}

function fakeClient(
  series: { ticker: string; title: string; category: string; tags: string[] | null },
  marketFields: { title?: string; yes_sub_title?: string; no_sub_title?: string } = {},
): KalshiClient {
  let calls = 0;
  return {
    getMarket: async (t: string) => {
      calls++;
      return {
        market: {
          ticker: t,
          event_ticker: 'EVT-1',
          title: marketFields.title ?? 'Market title',
          yes_sub_title: marketFields.yes_sub_title,
          no_sub_title: marketFields.no_sub_title,
        },
      };
    },
    getEvent: async () => ({ event: { event_ticker: 'EVT-1', series_ticker: series.ticker, title: 'Event title' } }),
    getSeries: async () => ({ series }),
    get callCount() {
      return calls;
    },
  } as unknown as KalshiClient;
}

describe('Classifier', () => {
  it('classifies a tagged sports market and caches it', async () => {
    const cache = memoryCache();
    const client = fakeClient({ ticker: 'KXNFLGAME', title: 'NFL game', category: 'Sports', tags: ['Football'] });
    const clf = new Classifier(client, cache);

    const first = await clf.classifyMarket('KXNFLGAME-26SEP08-DET');
    expect(first).toMatchObject({ sport: 'Football', isSport: true, source: 'tags' });
    expect(cache.store.size).toBe(1);

    const second = await clf.classifyMarket('KXNFLGAME-26SEP08-DET');
    expect(second.sport).toBe('Football');
    expect((client as unknown as { callCount: number }).callCount).toBe(1); // served from cache
  });

  it('falls back to ticker prefix for untagged sports series', async () => {
    const clf = new Classifier(fakeClient({ ticker: 'KXNFLWINSDET', title: 'Lions wins', category: 'Sports', tags: null }), memoryCache());
    const r = await clf.classifyMarket('KXNFLWINSDET-26-10');
    expect(r).toMatchObject({ sport: 'Football', isSport: true, source: 'ticker-prefix' });
  });

  it('uses Other Sports for unmapped sports series', async () => {
    const clf = new Classifier(fakeClient({ ticker: 'KXALPHAARENA', title: 'Alpha Arena', category: 'Sports', tags: null }), memoryCache());
    const r = await clf.classifyMarket('KXALPHAARENA-26');
    expect(r).toMatchObject({ sport: 'Other Sports', isSport: true, source: 'fallback' });
  });

  it('classifies non-sports markets as not sport', async () => {
    const clf = new Classifier(fakeClient({ ticker: 'KXFED', title: 'Fed rates', category: 'Economics', tags: ['Fed'] }), memoryCache());
    const r = await clf.classifyMarket('FED-23DEC-T3.00');
    expect(r).toMatchObject({ sport: 'Economics', isSport: false, source: 'category' });
  });

  it('does not cache failures and still returns a postable fallback', async () => {
    const cache = memoryCache();
    const failing = { getMarket: async () => { throw new Error('503'); } } as unknown as KalshiClient;
    const clf = new Classifier(failing, cache);
    const r = await clf.classifyMarket('KXWHATEVER-1');
    expect(r).toMatchObject({ sport: 'Other Sports', isSport: true, source: 'fallback' });
    expect(cache.store.size).toBe(0);
  });

  it('stores yes/no subtitles separately from the market title', async () => {
    const cache = memoryCache();
    const client = fakeClient(
      { ticker: 'KXMLBTOTAL', title: 'MLB Total', category: 'Sports', tags: ['Baseball'] },
      {
        title: 'Detroit vs Chicago C Total Runs?',
        yes_sub_title: 'Over 7.5 runs scored',
        no_sub_title: 'Over 7.5 runs scored',
      },
    );
    const clf = new Classifier(client, cache);
    const r = await clf.classifyMarket('KXMLBTOTAL-26JUL212005DETCHC-8');
    expect(r).toMatchObject({
      marketTitle: 'Detroit vs Chicago C Total Runs?',
      yesSubTitle: 'Over 7.5 runs scored',
      noSubTitle: 'Over 7.5 runs scored',
      sport: 'Baseball',
    });
    expect(r.comboLegs).toEqual([]);
  });

  it('expands mve_selected_legs into readable combo legs', async () => {
    const cache = memoryCache();
    const comboTicker = 'KXMVECROSSCATEGORY-SHARD1-S2026BFDD91B00CC-78A431F5CD7';
    const byTicker: Record<string, { title?: string; yes_sub_title?: string; mve_selected_legs?: { market_ticker: string; side: string }[] }> = {
      [comboTicker]: {
        mve_selected_legs: [
          { market_ticker: 'KXLEG-A', side: 'yes' },
          { market_ticker: 'KXLEG-B', side: 'no' },
          { market_ticker: 'KXLEG-C', side: 'yes' },
          { market_ticker: 'KXLEG-D', side: 'yes' },
        ],
      },
      'KXLEG-A': { yes_sub_title: 'Lakers ML' },
      'KXLEG-B': { yes_sub_title: 'Over 220.5' },
      'KXLEG-C': { title: 'Chiefs win' },
      'KXLEG-D': { yes_sub_title: 'Both teams to score' },
    };
    const client = {
      getMarket: async (t: string) => ({
        market: { ticker: t, event_ticker: 'EVT-MVE', ...(byTicker[t] ?? {}) },
      }),
      getEvent: async () => ({ event: { event_ticker: 'EVT-MVE', series_ticker: 'KXMVECROSSCATEGORY', title: 'Combo' } }),
      getSeries: async () => ({ series: { ticker: 'KXMVECROSSCATEGORY', title: 'Cross category', category: 'Sports', tags: null } }),
    } as unknown as KalshiClient;

    const r = await new Classifier(client, cache).classifyMarket(comboTicker);
    expect(r.comboLegs).toEqual([
      { side: 'yes', text: 'Combo · Lakers ML', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'Combo · Over 220.5', marketTicker: 'KXLEG-B' },
      { side: 'yes', text: 'Combo · Chiefs win', marketTicker: 'KXLEG-C' },
      { side: 'yes', text: 'Combo · Both teams to score', marketTicker: 'KXLEG-D' },
    ]);
    expect(cache.store.get(comboTicker)?.comboLegs).toHaveLength(4);
  });

  it('keeps the market and combo legs when event/series lookup fails', async () => {
    const comboTicker = 'KXMVECROSSCATEGORY-SHARD1-S2026AAA-BBB';
    const client = {
      getMarket: async (t: string) => {
        if (t === comboTicker) {
          return {
            market: {
              ticker: t,
              event_ticker: 'EVT-MVE',
              mve_selected_legs: [
                { market_ticker: 'KXLEG-A', side: 'yes' },
                { market_ticker: 'KXLEG-B', side: 'no' },
              ],
            },
          };
        }
        return { market: { ticker: t, event_ticker: 'LEG-EVT', yes_sub_title: t === 'KXLEG-A' ? 'Alpha' : 'Beta' } };
      },
      getEvent: async () => {
        throw new Error('404');
      },
      getSeries: async () => {
        throw new Error('should not be called');
      },
    } as unknown as KalshiClient;

    const r = await new Classifier(client, memoryCache()).classifyMarket(comboTicker);
    expect(r.comboLegs).toEqual([
      { side: 'yes', text: 'Alpha', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'Beta', marketTicker: 'KXLEG-B' },
    ]);
    expect(r.marketTitle).toBeUndefined();
    expect(r.sport).toBe('Other Sports');
  });

  it('uses the leg ticker when a leg market fetch fails', async () => {
    const comboTicker = 'KXMVECROSSCATEGORY-SHARD1-S2026CCC-DDD';
    const client = {
      getMarket: async (t: string) => {
        if (t === 'KXLEG-MISS') throw new Error('404');
        if (t === comboTicker) {
          return {
            market: {
              ticker: t,
              event_ticker: 'EVT-MVE',
              mve_selected_legs: [
                { market_ticker: 'KXLEG-A', side: 'yes' },
                { market_ticker: 'KXLEG-MISS', side: 'no' },
              ],
            },
          };
        }
        return { market: { ticker: t, event_ticker: 'LEG-EVT', yes_sub_title: 'Alpha' } };
      },
      getEvent: async () => ({ event: { event_ticker: 'EVT-MVE', series_ticker: 'KXMVECROSSCATEGORY', title: 'Combo' } }),
      getSeries: async () => ({ series: { ticker: 'KXMVECROSSCATEGORY', title: 'x', category: 'Sports', tags: null } }),
    } as unknown as KalshiClient;

    const r = await new Classifier(client, memoryCache()).classifyMarket(comboTicker);
    expect(r.comboLegs).toEqual([
      { side: 'yes', text: 'Combo · Alpha', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'KXLEG-MISS', marketTicker: 'KXLEG-MISS' },
    ]);
  });

  it('re-fetches a cached KXMVE ticker that has no comboLegs yet', async () => {
    const cache = memoryCache();
    const ticker = 'KXMVECROSSCATEGORY-SHARD1-S2026EEE-FFF';
    cache.saveMarketInfo({ marketTicker: ticker, sport: 'Other Sports', isSport: true, source: 'fallback' });
    let marketCalls = 0;
    const client = {
      getMarket: async (t: string) => {
        marketCalls++;
        if (t === ticker) {
          return {
            market: {
              ticker: t,
              event_ticker: 'EVT-MVE',
              mve_selected_legs: [
                { market_ticker: 'KXLEG-A', side: 'yes' },
                { market_ticker: 'KXLEG-B', side: 'no' },
              ],
            },
          };
        }
        return { market: { ticker: t, event_ticker: 'LEG-EVT', yes_sub_title: 'Pick' } };
      },
      getEvent: async () => ({ event: { event_ticker: 'EVT-MVE', series_ticker: 'KXMVECROSSCATEGORY', title: 'Combo' } }),
      getSeries: async () => ({ series: { ticker: 'KXMVECROSSCATEGORY', title: 'x', category: 'Sports', tags: null } }),
    } as unknown as KalshiClient;

    const r = await new Classifier(client, cache).classifyMarket(ticker);
    expect(r.comboLegs).toHaveLength(2);
    expect(marketCalls).toBeGreaterThan(0);
  });

  it('does not re-fetch a KXMVE ticker once comboLegs have been resolved', async () => {
    const cache = memoryCache();
    const ticker = 'KXMVECROSSCATEGORY-SHARD1-S2026GGG-HHH';
    cache.saveMarketInfo({
      marketTicker: ticker,
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      scope: '',
      comboLegs: [
        { side: 'yes', text: 'A', marketTicker: 'KXLEG-A' },
        { side: 'no', text: 'B', marketTicker: 'KXLEG-B' },
      ],
    });
    const client = {
      getMarket: async () => {
        throw new Error('should use cache');
      },
      getEvent: async () => {
        throw new Error('should use cache');
      },
      getSeries: async () => {
        throw new Error('should use cache');
      },
    } as unknown as KalshiClient;

    const r = await new Classifier(client, cache).classifyMarket(ticker);
    expect(r.comboLegs).toHaveLength(2);
  });

  it('keeps a stored matchup when the event lookup fails on refetch', async () => {
    const cache = memoryCache();
    const ticker = 'KXNFLGAME-26NOV23CINWAS-WAS';
    cache.saveMarketInfo({
      marketTicker: ticker,
      sport: 'Football',
      isSport: true,
      source: 'tags',
      eventTitle: 'Cincinnati vs Washington',
      eventSubTitle: 'CIN vs WAS (Nov 23)',
      marketTitle: 'Washington wins',
    });
    let eventCalls = 0;
    const client = {
      getMarket: async () => ({
        market: { ticker, event_ticker: 'EVT', title: 'Washington wins', yes_sub_title: 'Washington' },
      }),
      getEvent: async () => {
        eventCalls++;
        throw new Error('500');
      },
      getSeries: async () => {
        throw new Error('should not be called');
      },
    } as unknown as KalshiClient;

    const clf = new Classifier(client, cache);
    const r = await clf.classifyMarket(ticker);
    expect(r.eventTitle).toBe('Cincinnati vs Washington');
    expect(r.eventSubTitle).toBe('CIN vs WAS (Nov 23)');
    expect(r.scope).toBe('');
    await clf.classifyMarket(ticker);
    expect(eventCalls).toBe(1);
  });

  it('leaves a saved parlay alone once its legs are market ids', async () => {
    const cache = memoryCache();
    const ticker = 'KXMVECROSSCATEGORY-S2026AAA-BBB';
    cache.saveMarketInfo({
      marketTicker: ticker,
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      scope: '',
      comboLegs: [
        { side: 'yes', text: 'KXLEG-A', marketTicker: 'KXLEG-A' },
        { side: 'no', text: 'KXLEG-B', marketTicker: 'KXLEG-B' },
      ],
    });
    let comboCalls = 0;
    const client = {
      getMarket: async (t: string) => {
        if (t === ticker) {
          comboCalls++;
          return {
            market: {
              ticker: t,
              event_ticker: 'EVT-MVE',
              title: 'yes Alpha,no Beta',
              mve_selected_legs: [
                { market_ticker: 'KXLEG-A', side: 'yes' },
                { market_ticker: 'KXLEG-B', side: 'no' },
              ],
            },
          };
        }
        return { market: { ticker: t, event_ticker: 'LEG-EVT', yes_sub_title: t === 'KXLEG-A' ? 'Alpha' : 'Beta' } };
      },
      getEvent: async () => ({ event: { event_ticker: 'EVT-MVE', series_ticker: 'KXMVECROSSCATEGORY', title: 'Combo' } }),
      getSeries: async () => ({ series: { ticker: 'KXMVECROSSCATEGORY', title: 'x', category: 'Sports', tags: null } }),
    } as unknown as KalshiClient;

    const r = await new Classifier(client, cache).classifyMarket(ticker);
    expect(comboCalls).toBe(0);
    expect(r.comboLegs).toEqual([
      { side: 'yes', text: 'KXLEG-A', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'KXLEG-B', marketTicker: 'KXLEG-B' },
    ]);
  });

  it('looks a legless parlay up again on the next call and does not cache the miss', async () => {
    const ticker = 'KXMVECROSSCATEGORY-S2026CCC-DDD';
    let comboCalls = 0;
    const client = {
      getMarket: async (t: string) => {
        if (t === ticker) {
          comboCalls++;
          if (comboCalls === 1) return { market: { ticker: t, event_ticker: 'EVT-MVE' } };
          return {
            market: {
              ticker: t,
              event_ticker: 'EVT-MVE',
              title: 'yes Alpha,no Beta',
              mve_selected_legs: [
                { market_ticker: 'KXLEG-A', side: 'yes' },
                { market_ticker: 'KXLEG-B', side: 'no' },
              ],
            },
          };
        }
        return { market: { ticker: t, event_ticker: 'LEG-EVT', yes_sub_title: t === 'KXLEG-A' ? 'Alpha' : 'Beta' } };
      },
      getEvent: async () => ({ event: { event_ticker: 'EVT-MVE', series_ticker: 'KXMVECROSSCATEGORY', title: 'Combo' } }),
      getSeries: async () => ({ series: { ticker: 'KXMVECROSSCATEGORY', title: 'x', category: 'Sports', tags: null } }),
    } as unknown as KalshiClient;

    const cache = memoryCache();
    const clf = new Classifier(client, cache);
    const first = await clf.classifyMarket(ticker);
    expect(comboCalls).toBe(1);
    expect(first.comboLegs).toBeUndefined();
    expect(cache.store.size).toBe(0);

    const second = await clf.classifyMarket(ticker);
    expect(comboCalls).toBe(2);
    expect(second.comboLegs?.map((leg) => leg.text)).toEqual(['Combo · Alpha', 'Combo · Beta']);
    expect(cache.store.size).toBe(1);
  });

  it('stores a parlay it gave up on so the next read does not fetch', async () => {
    const ticker = 'KXMVECROSSCATEGORY-S2026EEE-FFF';
    let calls = 0;
    const client = {
      getMarket: async () => {
        calls++;
        throw new Error('404');
      },
      getEvent: async () => {
        throw new Error('should not be called');
      },
      getSeries: async () => {
        throw new Error('should not be called');
      },
    } as unknown as KalshiClient;
    const cache = memoryCache();
    const clf = new Classifier(client, cache);
    const missed = await clf.classifyMarket(ticker);
    expect(cache.store.size).toBe(0);
    clf.settle(missed);
    const again = await clf.classifyMarket(ticker);
    expect(calls).toBe(1);
    expect(again.comboLegs).toEqual([]);
  });
});

describe('parlayRetryDelayMs', () => {
  const fill = 1_000_000;

  it('waits 2s, then 10s, then 30s, inside 45s of the fill', () => {
    expect(parlayRetryDelayMs(0, fill, fill + 750)).toBe(2_000);
    expect(parlayRetryDelayMs(1, fill, fill + 2_750)).toBe(10_000);
    expect(parlayRetryDelayMs(2, fill, fill + 12_750)).toBe(30_000);
    expect(parlayRetryDelayMs(3, fill, fill + 42_750)).toBeNull();
  });

  it('posts as-is once the next wait would pass 45s', () => {
    expect(parlayRetryDelayMs(0, fill, fill + 44_000)).toBeNull();
    expect(parlayRetryDelayMs(2, fill, fill + 20_000)).toBeNull();
  });
});
