import { describe, expect, it } from 'vitest';
import { BetTrackerDb } from '../src/db/index.js';
import { LeaderboardService } from '../src/leaderboard.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { fakeRest } from './fakeDiscord.js';

function fakePoster(): { poster: DiscordPoster; sent: string[] } {
  const sent: string[] = [];
  const poster = new DiscordPoster({
    channelId: '123456789012345678',
    minGapMs: 0,
    rest: fakeRest((async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200 });
    }) as typeof fetch),
  });
  return { poster, sent };
}

describe('LeaderboardService', () => {
  it('debounces a burst of settlements into a single post', async () => {
    const db = new BetTrackerDb(':memory:');
    const { poster, sent } = fakePoster();
    const service = new LeaderboardService(db, poster, { debounceMs: 30 });

    // 5 settlements land in one reconcile pass
    for (let i = 0; i < 5; i++) service.requestPost();
    await new Promise((r) => setTimeout(r, 120));
    await poster.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Leaderboard');
    service.stop();
  });

  it('postNow posts immediately with computed rows grouped by user', async () => {
    const db = new BetTrackerDb(':memory:');
    db.saveMarketInfo({ marketTicker: 'M1', sport: 'Football', isSport: true, source: 'tags' });
    db.processFill({
      userName: 'Alice', tradeId: 't1', orderId: 'o1', marketTicker: 'M1', action: 'buy', side: 'yes',
      countCc: 1000, yesPriceMicro: 500_000, sidePriceMicro: 500_000, feeMicro: 0,
      tsMs: 1, source: 'ws', raw: {},
    });
    db.applySettlement({
      ticker: 'M1', event_ticker: 'E1', market_result: 'yes',
      yes_count_fp: '10.00', yes_total_cost_dollars: '5.00', no_count_fp: '0.00',
      no_total_cost_dollars: '0.00', revenue: 1000, settled_time: '2026-09-09T00:00:00Z', fee_cost: '0.00',
    }, 'Alice');

    const { poster, sent } = fakePoster();
    const service = new LeaderboardService(db, poster);
    const id = await service.postNow();
    expect(id).toBe('m1');
    expect(sent[0]).toContain('Alice');
    expect(sent[0]).toContain('1W');
    expect(sent[0]).toContain('+$5.00');
  });
});
