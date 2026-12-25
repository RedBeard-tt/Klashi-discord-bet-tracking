import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEG_ICON_PNG } from '../src/discord/legIconImages.js';
import { loadLegIcons, TEXT_LEG_ICONS } from '../src/discord/legIcons.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { DiscordRest } from '../src/discord/rest.js';
import { fakeRest, pauseStore } from './fakeDiscord.js';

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
  loadLegIcons({ rest: fakeRest(fetchImpl, { apiBase: API }), timeoutMs });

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
    ['a rejected token', '/applications/@me', 401, 'Discord answered 401'],
    ['a rate limit', '/applications/42/emojis', 429, 'Discord rate limit'],
  ])('falls back to text after %s, without retrying', async (_label, path, status, reason) => {
    const discord = fakeDiscord([], (c) => (c.path === path ? new Response('{}', { status }) : undefined));
    expect(await load(discord.fetchImpl)).toEqual(TEXT_LEG_ICONS);
    expect(discord.calls.filter((c) => c.path === path)).toHaveLength(1);
    const logged = warn.mock.calls.map((args: unknown[]) => String(args[0])).join('\n');
    expect(logged).toContain(reason);
    expect(logged).not.toContain('secret-token');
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
    const rest = new DiscordRest({ botToken: 'first-half\nsecond-half', apiBase: 'http://127.0.0.1:1', store: pauseStore() });
    const icons = await loadLegIcons({ rest });
    expect(icons).toEqual(TEXT_LEG_ICONS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/first-half|second-half/);
  });

  it('makes the poster wait out a ban it ran into', async () => {
    const ban = () => Response.json({ retry_after: 600 }, { status: 429 });
    const discord = fakeDiscord([], (c) => (c.path === '/applications/@me' ? ban() : undefined));
    const rest = fakeRest(discord.fetchImpl, { apiBase: API });
    expect(await loadLegIcons({ rest })).toEqual(TEXT_LEG_ICONS);

    const sleeps: number[] = [];
    const poster = new DiscordPoster({
      rest,
      channelId: '1',
      minGapMs: 0,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        throw new Error('stop here'); // the wait is the point, not the post after it
      },
    });
    await expect(poster.post({ content: 'x' })).rejects.toThrow('stop here');
    expect(sleeps[0]).toBeGreaterThan(599_000);
    expect(discord.calls).toHaveLength(1);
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
