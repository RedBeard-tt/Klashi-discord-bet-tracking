/**
 * Evidence-gathering probe for sport classification (public API, no auth).
 * Dumps series ticker/category/tags/title for the Sports category (and a sample of
 * all categories) to docs/sport-mapping-evidence.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = process.env.KALSHI_REST_BASE ?? 'https://api.elections.kalshi.com/trade-api/v2';

interface Series {
  ticker: string;
  title: string;
  category: string;
  tags: string[] | null;
  frequency?: string;
}

async function getJson(path: string): Promise<any> {
  const res = await fetch(BASE + path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function listSeries(category?: string): Promise<Series[]> {
  const out: Series[] = [];
  let cursor = '';
  do {
    const q = new URLSearchParams();
    q.set('limit', '200');
    if (category) q.set('category', category);
    if (cursor) q.set('cursor', cursor);
    const page = await getJson(`/series/?${q}`);
    out.push(...(page.series ?? []));
    cursor = page.cursor ?? '';
  } while (cursor);
  return out;
}

const sports = await listSeries('Sports');
console.log(`Sports category series: ${sports.length}`);

const categoryCounts = new Map<string, number>();
const tagCounts = new Map<string, number>();
const prefixCounts = new Map<string, number>();
for (const s of sports) {
  categoryCounts.set(s.category, (categoryCounts.get(s.category) ?? 0) + 1);
  for (const t of s.tags ?? []) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
  const prefix = /^([A-Z]+)/.exec(s.ticker)?.[1] ?? '';
  prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
}

const evidence = {
  probed_at: new Date().toISOString(),
  base_url: BASE,
  sports_series_count: sports.length,
  tag_frequency: Object.fromEntries([...tagCounts.entries()].sort((a, b) => b[1] - a[1])),
  ticker_prefix_frequency: Object.fromEntries([...prefixCounts.entries()].sort((a, b) => b[1] - a[1])),
  series: sports
    .map((s) => ({ ticker: s.ticker, title: s.title, category: s.category, tags: s.tags }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker)),
};

mkdirSync('docs', { recursive: true });
writeFileSync('docs/sport-mapping-evidence.json', JSON.stringify(evidence, null, 2));
console.log('Top tags:', [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25));
console.log('Top ticker prefixes:', [...prefixCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15));
console.log('Wrote docs/sport-mapping-evidence.json');
