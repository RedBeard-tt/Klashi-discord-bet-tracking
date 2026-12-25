import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordPoster, type DiscordPosterOptions } from '../src/discord/poster.js';
import { DiscordRest, parseDiscord429, type DiscordRestOptions } from '../src/discord/rest.js';
import { fakeRest, pauseStore } from './fakeDiscord.js';

const START = 1_800_000_000_000;
let clock = START;
let sleeps: number[] = [];

beforeEach(() => {
  clock = START;
  sleeps = [];
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const limited = (retryAfter: number) => Response.json({ retry_after: retryAfter }, { status: 429 });
const ok = (id: string) => Response.json({ id });

/** A poster whose Discord gives `answers` in order. Sleeping moves the clock. */
function setup(answers: Array<() => Response>, rest: Partial<DiscordRestOptions> = {}, opts: Partial<DiscordPosterOptions> = {}) {
  const sent: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return answers[sent.length - 1]!();
  }) as typeof fetch;
  const store = pauseStore();
  const poster = new DiscordPoster({
    rest: fakeRest(fetchImpl, { store, ...rest }),
    channelId: '123456789012345678',
    minGapMs: 0,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    ...opts,
  });
  return { poster, sent, saved: store.saved };
}

describe('DiscordPoster', () => {
  it('posts sequentially and returns the message id', async () => {
    const { poster, sent } = setup([() => ok('msg-1'), () => ok('msg-2')]);
    expect(await Promise.all([poster.post({ content: 'one' }), poster.post({ content: 'two' })])).toEqual(['msg-1', 'msg-2']);
    expect(sent[0]).toContain('one');
    expect(sent[1]).toContain('two');
  });

  it('waits out a short 429 and then succeeds', async () => {
    const { poster, sent } = setup([() => limited(2), () => ok('ok')]);
    expect(await poster.post({ content: 'x' })).toBe('ok');
    expect(sent).toHaveLength(2);
    expect(sleeps).toEqual([2250]);
  });

  it('pauses for the cooldown after repeated 429s instead of hammering, then drops the message', async () => {
    const { poster, sent } = setup([() => limited(1), () => limited(1), () => limited(1), () => ok('after-pause')]);
    expect(await poster.post({ content: 'x' })).toBeNull();
    expect(sent).toHaveLength(3);
    expect(await poster.post({ content: 'y' })).toBe('after-pause');
    expect(sleeps).toEqual([1250, 15 * 60_000, 15 * 60_000]);
  });

  it('gives up on hard 4xx without retrying and keeps the queue alive', async () => {
    const { poster, sent } = setup([() => new Response('forbidden', { status: 403 }), () => ok('after-failure')]);
    expect(await poster.post({ content: 'bad' })).toBeNull();
    expect(await poster.post({ content: 'good' })).toBe('after-failure');
    expect(sent).toHaveLength(2);
  });

  it('does not probe a multi-hour ban, including a queued backlog, and forgets it once a post lands', async () => {
    const { poster, sent, saved } = setup([() => limited(36_377), () => ok('a'), () => ok('b')]);
    expect(await Promise.all([poster.post({ content: 'backlog-a' }), poster.post({ content: 'backlog-b' })])).toEqual(['a', 'b']);
    expect(sent).toHaveLength(3);
    expect(sleeps).toEqual([36_377_000 + 250]);
    expect(saved).toEqual([START + 36_377_000 + 250, 0]);
  });

  it('waits out a ban left over from before a restart', async () => {
    const { poster, sent } = setup([() => ok('ok')], { store: pauseStore(START + 400_000) });
    expect(await poster.post({ content: 'x' })).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(sleeps).toEqual([400_000]);
  });

  it('skips Discord HTTP entirely when postingEnabled is false', async () => {
    const { poster, sent } = setup([], {}, { postingEnabled: false });
    expect(await poster.post({ content: 'x' })).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('DiscordRest', () => {
  it('sends nothing for any caller while a pause is on', async () => {
    const fetchImpl = vi.fn(async () => limited(600));
    const rest = fakeRest(fetchImpl as unknown as typeof fetch);
    expect(await rest.call('/applications/@me')).toEqual({ limited: true, strikes: 0 });
    expect(await rest.call('/channels/1/messages', { body: {} })).toEqual({ limited: true, strikes: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 601_000;
    await rest.call('/applications/@me');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps a malformed token out of the error it throws', async () => {
    // Real fetch: it rejects the header before connecting and quotes the value in its error.
    const rest = new DiscordRest({ botToken: 'first-half\nsecond-half', apiBase: 'http://127.0.0.1:1', store: pauseStore() });
    const error = await rest.call('/x').catch(String);
    expect(error).toContain('[token]');
    expect(error).not.toMatch(/first-half|second-half/);
  });
});

describe('parseDiscord429', () => {
  it('takes the longest of body and headers, with a floor and padding', async () => {
    const res = Response.json(
      { retry_after: 0.5, global: true },
      { status: 429, headers: { 'retry-after': '1.5', 'x-ratelimit-reset-after': '2' } },
    );
    expect(await parseDiscord429(res)).toEqual({ waitMs: 2250, global: true });
  });

  it('honors a multi-hour retry_after instead of probing early', async () => {
    expect((await parseDiscord429(limited(36_377))).waitMs).toBe(36_377_000 + 250);
  });

  it('caps only corrupt retry_after values beyond a day', async () => {
    expect((await parseDiscord429(limited(10_000_000))).waitMs).toBe(24 * 60 * 60 * 1000);
  });
});
