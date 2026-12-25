import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInBackground } from '../src/background.js';
import { BetTrackerDb } from '../src/db/index.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { LeaderboardService } from '../src/leaderboard.js';
import { fakeRest } from './fakeDiscord.js';

let errors: string[] = [];
const unhandled = vi.fn();

beforeEach(() => {
  errors = [];
  unhandled.mockClear();
  vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push((JSON.parse(line) as { msg: string }).msg));
  process.on('unhandledRejection', unhandled);
});
afterEach(() => {
  process.off('unhandledRejection', unhandled);
  vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('runInBackground', () => {
  it.each([
    ['a rejection', () => Promise.reject(new Error('boom'))],
    [
      'a throw before the first await',
      () => {
        throw new Error('boom');
      },
    ],
  ])('turns %s into one log line', async (_label, work) => {
    runInBackground('settlement post', work, { user: 'Alice' });
    await settle();
    expect(errors).toEqual(['Alice: settlement post failed: Error: boom']);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('leaderboard refresh', () => {
  it('survives a Discord reply that is not JSON', async () => {
    const rest = fakeRest((async () => new Response('<html>')) as typeof fetch);
    const service = new LeaderboardService(new BetTrackerDb(':memory:'), new DiscordPoster({ rest, channelId: '1', minGapMs: 0 }), { debounceMs: 0 });
    service.requestPost();
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('leaderboard post failed');
    expect(unhandled).not.toHaveBeenCalled();
  });
});
