import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { KalshiApiError, KalshiClient, fillTsMs } from '../src/kalshi/client.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

function makeClient(handler: (url: URL, attempt: number) => Response | Promise<Response>) {
  let calls = 0;
  const client = new KalshiClient({
    restBase: 'https://example.test/trade-api/v2',
    apiKeyId: 'k',
    privateKeyPem: pem,
    maxRetries: 3,
    fetchImpl: (async (input: string | URL | Request) => {
      calls++;
      return handler(new URL(String(input)), calls);
    }) as typeof fetch,
  });
  return { client, getCalls: () => calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

describe('fillTsMs', () => {
  it('parses created_time', () => {
    expect(fillTsMs({ trade_id: 't', created_time: '2026-01-01T00:00:00Z' } as any)).toBe(Date.parse('2026-01-01T00:00:00Z'));
  });
  it('falls back to ts (seconds)', () => {
    expect(fillTsMs({ trade_id: 't', ts: 1_700_000_000 } as any)).toBe(1_700_000_000_000);
  });
  it('throws when both created_time and ts are missing', () => {
    expect(() => fillTsMs({ trade_id: 'x' } as any)).toThrow('has no parseable timestamp');
  });
  it('throws when created_time is invalid and ts is absent', () => {
    expect(() => fillTsMs({ trade_id: 'x', created_time: 'not-a-date' } as any)).toThrow('has no parseable timestamp');
  });
});

describe('KalshiClient', () => {
  it('paginates getAllFillsSince until cursor is empty and sorts oldest-first', async () => {
    const pages: Record<string, unknown> = {
      '': { fills: [{ trade_id: 'b', created_time: '2026-01-02T00:00:00Z' }], cursor: 'p2' },
      p2: { fills: [{ trade_id: 'a', created_time: '2026-01-01T00:00:00Z' }], cursor: '' },
    };
    const { client } = makeClient((url) => json(pages[url.searchParams.get('cursor') ?? '']));
    const fills = await client.getAllFillsSince(0);
    expect(fills.map((f) => f.trade_id)).toEqual(['a', 'b']);
  });

  it('paginates getAllMarketPositions passing count_filter=position until cursor empties', async () => {
    const filters: string[] = [];
    const pages: Record<string, unknown> = {
      '': { market_positions: [{ ticker: 'A', position_fp: '10.00' }], event_positions: [], cursor: 'p2' },
      p2: { market_positions: [{ ticker: 'B', position_fp: '-5.00' }], event_positions: [], cursor: '' },
    };
    const { client } = makeClient((url) => {
      filters.push(url.searchParams.get('count_filter') ?? '');
      return json(pages[url.searchParams.get('cursor') ?? '']);
    });
    const positions = await client.getAllMarketPositions();
    expect(positions.map((p) => p.ticker)).toEqual(['A', 'B']);
    expect(filters).toEqual(['position', 'position']); // count_filter sent on every page
  });

  it('retries on 429 honoring Retry-After, then succeeds', async () => {
    const { client, getCalls } = makeClient((_url, attempt) =>
      attempt === 1 ? json({ error: 'rate limited' }, 429, { 'retry-after': '0' }) : json({ balance: 123 }),
    );
    const res = await client.getBalance();
    expect(res.balance).toBe(123);
    expect(getCalls()).toBe(2);
  });

  it('retries on 5xx with backoff and eventually throws KalshiApiError', async () => {
    const { client, getCalls } = makeClient(() => json({ error: 'boom' }, 500));
    await expect(client.getBalance()).rejects.toThrow(KalshiApiError);
    expect(getCalls()).toBe(4); // initial + 3 retries
  }, 30000);

  it('does not retry on 4xx client errors', async () => {
    const { client, getCalls } = makeClient(() => json({ error: 'nope' }, 404));
    await expect(client.getMarket('NOPE')).rejects.toThrow(KalshiApiError);
    expect(getCalls()).toBe(1);
  });

  it('loads component markets by ticker in chunks', async () => {
    const seen: string[] = [];
    const { client } = makeClient((url) => {
      seen.push(url.searchParams.get('tickers') ?? '');
      const tickers = (url.searchParams.get('tickers') ?? '').split(',').filter(Boolean);
      return json({ markets: tickers.map((ticker) => ({ ticker, event_ticker: 'E' })), cursor: '' });
    });
    const tickers = Array.from({ length: 21 }, (_, i) => `KXLEG-${i}`);
    const markets = await client.getMarketsByTickers(tickers);
    expect(markets.map((m) => m.ticker)).toEqual(tickers);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.split(',')).toHaveLength(20);
    expect(seen[1]).toBe('KXLEG-20');
  });
});
