import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEG_ICON_PNG } from '../src/discord/legIconImages.js';
import { loadLegIcons, shouldLoadLegIcons, TEXT_LEG_ICONS } from '../src/discord/legIcons.js';

const API = 'https://discord.test/api/v10';

interface Call {
  method: string;
  path: string;
  auth: string | undefined;
  body: any;
}

/** A Discord app that already owns `existing`. `override` replaces the answer to one call. */
function fakeDiscord(existing: { id: string; name: string }[], override?: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  let nextId = existing.length;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? 'GET',
      path: String(url).replace(API, ''),
      auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const replaced = override?.(call);
    if (replaced) return replaced;
    if (call.path === '/applications/@me') return Response.json({ id: '42' });
    if (call.path === '/applications/42/emojis' && call.method === 'GET') return Response.json({ items: existing });
    if (call.path === '/applications/42/emojis') return Response.json({ id: String(++nextId), name: call.body.name }, { status: 201 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl, posts: () => calls.filter((c) => c.method === 'POST') };
}

const load = (fetchImpl: typeof fetch, timeoutMs?: number) =>
  loadLegIcons({ botToken: 'secret-token', apiBase: API, fetchImpl, timeoutMs });

describe('loadLegIcons', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('uploads all three when the app has none', async () => {
    const discord = fakeDiscord([]);
    expect(await load(discord.fetchImpl)).toEqual({
      hit: '<:leg_hit:1>',
      miss: '<:leg_miss:2>',
      open: '<:leg_open:3>',
    });
    expect(discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /applications/@me',
      'GET /applications/42/emojis',
      'POST /applications/42/emojis',
      'POST /applications/42/emojis',
      'POST /applications/42/emojis',
    ]);
    expect(discord.calls.every((c) => c.auth === 'Bot secret-token')).toBe(true);
    expect(discord.posts().map((c) => c.body)).toEqual([
      { name: 'leg_hit', image: `data:image/png;base64,${LEG_ICON_PNG.leg_hit}` },
      { name: 'leg_miss', image: `data:image/png;base64,${LEG_ICON_PNG.leg_miss}` },
      { name: 'leg_open', image: `data:image/png;base64,${LEG_ICON_PNG.leg_open}` },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reuses existing emojis', async () => {
    const discord = fakeDiscord([
      { id: '7', name: 'leg_open' },
      { id: '8', name: 'unrelated' },
      { id: '9', name: 'leg_hit' },
      { id: '10', name: 'leg_miss' },
    ]);
    expect(await load(discord.fetchImpl)).toEqual({
      hit: '<:leg_hit:9>',
      miss: '<:leg_miss:10>',
      open: '<:leg_open:7>',
    });
    expect(discord.posts()).toHaveLength(0);
  });

  it('uploads only the missing one', async () => {
    const discord = fakeDiscord([
      { id: '1', name: 'leg_hit' },
      { id: '2', name: 'leg_open' },
    ]);
    expect((await load(discord.fetchImpl)).miss).toBe('<:leg_miss:3>');
    expect(discord.posts().map((c) => c.body.name)).toEqual(['leg_miss']);
  });

  it.each([
    ['a rejected token', '/applications/@me', 401],
    ['a rate limit', '/applications/42/emojis', 429],
  ])('falls back to text after %s, without retrying', async (_label, path, status) => {
    const discord = fakeDiscord([], (c) => (c.path === path ? new Response('{}', { status }) : undefined));
    expect(await load(discord.fetchImpl)).toEqual(TEXT_LEG_ICONS);
    expect(discord.calls.filter((c) => c.path === path)).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain(String(status));
    expect(String(warn.mock.calls[0]![0])).not.toContain('secret-token');
  });

  it('falls back to text for all three when the last upload fails', async () => {
    const discord = fakeDiscord([], (c) => (c.body?.name === 'leg_open' ? new Response('{}', { status: 400 }) : undefined));
    expect(await load(discord.fetchImpl)).toEqual(TEXT_LEG_ICONS);
  });

  it('falls back to text on a network error', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await load(fetchImpl)).toEqual(TEXT_LEG_ICONS);
  });

  it('keeps a token with a line break in it out of the log', async () => {
    // Real fetch: it rejects the header before connecting and quotes the value in its error.
    const icons = await loadLegIcons({ botToken: 'first-half\nsecond-half', apiBase: 'http://127.0.0.1:1' });
    expect(icons).toEqual(TEXT_LEG_ICONS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/first-half|second-half/);
  });

  it('gives up when Discord hangs', async () => {
    const fetchImpl = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as typeof fetch;
    expect(await load(fetchImpl, 20)).toEqual(TEXT_LEG_ICONS);
  }, 1000);

  it('uses plain brackets as the text marks', () => {
    expect(TEXT_LEG_ICONS).toEqual({ hit: '[\u2713]', miss: '[x]', open: '[-]' });
  });
});

describe('LEG_ICON_PNG', () => {
  it.each(Object.entries(LEG_ICON_PNG))('%s is a 128x128 PNG Discord accepts', (_name, base64) => {
    const png = Buffer.from(base64, 'base64');
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128]);
    expect(png.length).toBeLessThan(256 * 1024);
  });
});

describe('shouldLoadLegIcons', () => {
  it.each([
    ['posting is off', false, 0, false],
    ['a rate-limit pause is active', true, 1001, false],
    ['the pause has expired', true, 999, true],
    ['there is no pause', true, 0, true],
  ])('when %s', (_label, postingEnabled, pausedUntilMs, expected) => {
    expect(shouldLoadLegIcons(postingEnabled, pausedUntilMs, 1000)).toBe(expected);
  });
});
