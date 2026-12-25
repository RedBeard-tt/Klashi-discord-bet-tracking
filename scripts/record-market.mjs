/**
 * Save what Kalshi really sends for one market, so tests run on it instead of on an
 * invented payload. Public market data only: no key is used and nothing about an
 * account is read.
 *
 *   npm run record:market -- <TICKER> <file-name>
 *
 * Writes test/fixtures/kalshi/<file-name>.json as { "<request path>": <response body> }.
 * Then add the line the card should show to test/recordedMarkets.test.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';
const [ticker, name] = process.argv.slice(2);
if (!ticker || !/^[a-z0-9-]+$/.test(name ?? '')) {
  console.error('usage: npm run record:market -- <TICKER> <file-name>   (file-name: a-z, 0-9, dashes)');
  process.exit(1);
}

const recording = {};

async function record(path) {
  if (recording[path]) return recording[path];
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 && attempt < 4) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new Error(`Kalshi answered ${res.status} on ${path}`);
    const body = await res.json();
    delete body.markets; // GET /events nests every sibling market, and nothing here reads them
    recording[path] = body;
    return body;
  }
}

async function recordMarketAndEvent(marketTicker) {
  const { market } = await record(`/markets/${marketTicker}`);
  try {
    const { event } = await record(`/events/${market.event_ticker}`);
    return { market, event };
  } catch (err) {
    console.warn(`no event recorded: ${err.message}`); // combo events often 404, and so does the app's lookup
    return { market, event: null };
  }
}

const { market, event } = await recordMarketAndEvent(ticker);
if (event) await record(`/series/${event.series_ticker}`);
for (const leg of market.mve_selected_legs ?? []) await recordMarketAndEvent(leg.market_ticker);

mkdirSync('test/fixtures/kalshi', { recursive: true });
const out = `test/fixtures/kalshi/${name}.json`;
writeFileSync(out, `${JSON.stringify(recording, null, 1)}\n`);
console.log(`${out}: ${Object.keys(recording).length} responses`);
