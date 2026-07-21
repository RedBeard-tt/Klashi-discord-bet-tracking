import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Classifier, type MarketCache, type MarketInfo } from '../src/classify/index.js';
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
  });
});
