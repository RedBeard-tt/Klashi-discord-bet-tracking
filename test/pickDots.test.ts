import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PICK_DOT_PNG } from '../src/discord/pickDotImages.js';
import { FALLBACK_DOTS, loadPickDots } from '../src/discord/pickDots.js';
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
  loadPickDots({ rest: fakeRest(fetchImpl, { apiBase: API }), timeoutMs });

describe('loadPickDots', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('uploads all four when the app has none', async () => {
    const discord = fakeDiscord([]);
    expect(await load(discord.fetchImpl)).toEqual({
      placed: '<:pick_placed:1>',
      hit: '<:pick_hit:2>',
      miss: '<:pick_miss:3>',
      open: '<:pick_open:4>',
    });
    expect(discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /applications/@me',
      'GET /applications/42/emojis',
      'POST /applications/42/emojis',
      'POST /applications/42/emojis',
      'POST /applications/42/emojis',
      'POST /applications/42/emojis',
    ]);
    expect(discord.calls.every((c) => c.auth === 'Bot secret-token')).toBe(true);
    expect(discord.posts().map((c) => c.body)).toEqual([
      { name: 'pick_placed', image: `data:image/png;base64,${PICK_DOT_PNG.pick_placed}` },
      { name: 'pick_hit', image: `data:image/png;base64,${PICK_DOT_PNG.pick_hit}` },
      { name: 'pick_miss', image: `data:image/png;base64,${PICK_DOT_PNG.pick_miss}` },
      { name: 'pick_open', image: `data:image/png;base64,${PICK_DOT_PNG.pick_open}` },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reuses existing emojis', async () => {
    const discord = fakeDiscord([
      { id: '7', name: 'pick_open' },
      { id: '8', name: 'leg_hit' }, // the old bracket, still used by old cards
      { id: '9', name: 'pick_hit' },
      { id: '10', name: 'pick_miss' },
      { id: '11', name: 'pick_placed' },
    ]);
    expect(await load(discord.fetchImpl)).toEqual({
      placed: '<:pick_placed:11>',
      hit: '<:pick_hit:9>',
      miss: '<:pick_miss:10>',
      open: '<:pick_open:7>',
    });
    expect(discord.posts()).toHaveLength(0);
  });

  it('uploads only the missing one', async () => {
    const discord = fakeDiscord([
      { id: '1', name: 'pick_placed' },
      { id: '2', name: 'pick_hit' },
      { id: '3', name: 'pick_open' },
    ]);
    expect((await load(discord.fetchImpl)).miss).toBe('<:pick_miss:4>');
    expect(discord.posts().map((c) => c.body.name)).toEqual(['pick_miss']);
  });

  it.each([
    ['a rejected token', '/applications/@me', 401, 'Discord answered 401'],
    ['a rate limit', '/applications/42/emojis', 429, 'Discord rate limit'],
  ])('falls back to plain dots after %s, without retrying', async (_label, path, status, reason) => {
    const discord = fakeDiscord([], (c) => (c.path === path ? new Response('{}', { status }) : undefined));
    expect(await load(discord.fetchImpl)).toEqual(FALLBACK_DOTS);
    expect(discord.calls.filter((c) => c.path === path)).toHaveLength(1);
    const logged = warn.mock.calls.map((args: unknown[]) => String(args[0])).join('\n');
    expect(logged).toContain(reason);
    expect(logged).not.toContain('secret-token');
  });

  it('falls back to plain dots for all four when the last upload fails', async () => {
    const discord = fakeDiscord([], (c) => (c.body?.name === 'pick_open' ? new Response('{}', { status: 400 }) : undefined));
    expect(await load(discord.fetchImpl)).toEqual(FALLBACK_DOTS);
  });

  it('falls back to plain dots on a network error', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await load(fetchImpl)).toEqual(FALLBACK_DOTS);
  });

  it('keeps a token with a line break in it out of the log', async () => {
    // Real fetch: it rejects the header before connecting and quotes the value in its error.
    const rest = new DiscordRest({ botToken: 'first-half\nsecond-half', apiBase: 'http://127.0.0.1:1', store: pauseStore() });
    const dots = await loadPickDots({ rest });
    expect(dots).toEqual(FALLBACK_DOTS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/first-half|second-half/);
  });

  it('makes the poster wait out a ban it ran into', async () => {
    const ban = () => Response.json({ retry_after: 600 }, { status: 429 });
    const discord = fakeDiscord([], (c) => (c.path === '/applications/@me' ? ban() : undefined));
    const rest = fakeRest(discord.fetchImpl, { apiBase: API });
    expect(await loadPickDots({ rest })).toEqual(FALLBACK_DOTS);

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
    expect(await load(fetchImpl, 20)).toEqual(FALLBACK_DOTS);
  }, 1000);

  it('falls back to white, green, red, and black dots', () => {
    expect(FALLBACK_DOTS).toEqual({ placed: '\u26AA', hit: '\u{1F7E2}', miss: '\u{1F534}', open: '\u26AB' });
  });
});

describe('PICK_DOT_PNG', () => {
  it.each(Object.entries(PICK_DOT_PNG))('%s is a 128x128 PNG Discord accepts', (_name, base64) => {
    const png = Buffer.from(base64, 'base64');
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128]);
    expect(png.length).toBeLessThan(256 * 1024);
  });

  /** [r, g, b, a] at a point. The generator writes one IDAT chunk and unfiltered rows. */
  const pixel = (base64: string, x: number, y: number): number[] => {
    const png = Buffer.from(base64, 'base64');
    const raw = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const at = y * (128 * 4 + 1) + 1 + x * 4;
    return [...raw.subarray(at, at + 4)];
  };

  it.each([
    ['pick_placed', [0, 0, 0, 0]],
    ['pick_hit', [0x3b, 0xa5, 0x5d, 255]],
    ['pick_miss', [0xed, 0x42, 0x45, 255]],
    ['pick_open', [0x94, 0x9b, 0xa4, 255]],
  ] as const)('%s has the light gray outline and its own center', (name, center) => {
    expect(pixel(PICK_DOT_PNG[name], 64, 64)).toEqual(center);
    expect(pixel(PICK_DOT_PNG[name], 64 + 47, 64)).toEqual([0xc4, 0xc9, 0xce, 255]);
    expect(pixel(PICK_DOT_PNG[name], 0, 0)[3]).toBe(0);
  });
});
