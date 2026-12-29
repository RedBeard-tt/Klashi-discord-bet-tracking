/**
 * End-to-end verification: boots the real compiled app (dist/index.js) as a child
 * process against local mock Kalshi REST + WS servers and a mock Discord API.
 * Proves: startup backfill -> post, live WS fill -> post under 2s, settlement ->
 * WIN post + debounced leaderboard, won and lost parlays -> one dot per leg. `npm test` builds
 * dist first.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

interface DiscordPost {
  body: any;
  at: number;
}

describe('end-to-end (mocked Kalshi + Discord)', () => {
  let restServer: Server;
  let discordServer: Server;
  let wsServer: WebSocketServer;
  let wsSocket: ServerSocket | null = null;
  let app: ChildProcess;
  let tmpDir: string;

  const discordPosts: DiscordPost[] = [];
  const uploadedEmojis: string[] = [];
  const restFills: any[] = [];
  const restSettlements: any[] = [];
  let discordWaiters: Array<() => void> = [];

  const backfillFillTs = Date.now() - 60_000;

  /** The dot in front of each pick on a card. */
  const dotsOf = (post: DiscordPost): string[] =>
    post.body.embeds[0].description.split('\n\n')[0].split('\n').map((line: string) => line.split(' ')[0]);

  function notifyDiscord(): void {
    const w = discordWaiters;
    discordWaiters = [];
    for (const fn of w) fn();
  }

  function waitForDiscordPosts(count: number, timeoutMs = 15_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`timeout waiting for ${count} discord posts, have ${discordPosts.length}`)),
        timeoutMs,
      );
      const check = () => {
        if (discordPosts.length >= count) {
          clearTimeout(t);
          resolve();
        } else {
          discordWaiters.push(check);
        }
      };
      check();
    });
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bet-e2e-'));

    // ---- mock Kalshi REST ----
    restServer = createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      const p = url.pathname;
      const json = (body: unknown) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      };
      expect(req.headers['kalshi-access-key']).toBe('e2e-key');
      expect(req.headers['kalshi-access-signature']).toBeTruthy();
      if (p === '/trade-api/v2/portfolio/fills') return json({ fills: restFills, cursor: '' });
      if (p === '/trade-api/v2/portfolio/settlements') return json({ settlements: restSettlements, cursor: '' });
      if (p === '/trade-api/v2/portfolio/positions') return json({ market_positions: [], event_positions: [], cursor: '' });
      if (p === '/trade-api/v2/markets') {
        const results: Record<string, string> = { 'LEG-A': 'yes', 'LEG-B': 'no', 'LEG-C': '', 'LEG-D': 'yes' };
        const tickers = url.searchParams.get('tickers')!.split(',');
        return json({ markets: tickers.map((ticker) => ({ ticker, result: results[ticker] })), cursor: '' });
      }
      if (p.startsWith('/trade-api/v2/markets/')) {
        const ticker = decodeURIComponent(p.split('/').pop()!);
        const parlays: Record<string, string[]> = { 'KXMVE-LOST': ['LEG-A', 'LEG-B', 'LEG-C'], 'KXMVE-WON': ['LEG-A', 'LEG-D'] };
        if (parlays[ticker]) {
          const legs = parlays[ticker].map((leg) => ({
            event_ticker: 'KXNFLGAME-26SEP08',
            market_ticker: leg,
            side: 'yes',
          }));
          return json({ market: { ticker, event_ticker: 'KXMVE', title: 'Combo', mve_selected_legs: legs } });
        }
        return json({ market: { ticker, event_ticker: 'KXNFLGAME-26SEP08', title: `Market ${ticker}` } });
      }
      if (p.startsWith('/trade-api/v2/events/')) {
        return json({ event: { event_ticker: 'KXNFLGAME-26SEP08', series_ticker: 'KXNFLGAME', title: 'Lions vs Packers' } });
      }
      if (p.startsWith('/trade-api/v2/series/')) {
        return json({ series: { ticker: 'KXNFLGAME', title: 'NFL game winner', category: 'Sports', tags: ['Football'] } });
      }
      res.statusCode = 404;
      res.end('{}');
    });
    restServer.listen(0, '127.0.0.1');
    await once(restServer, 'listening');
    const restPort = (restServer.address() as { port: number }).port;

    // ---- mock Discord ----
    discordServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        expect(req.headers.authorization).toBe('Bot e2e-bot-token');
        res.setHeader('content-type', 'application/json');
        // The bot's own emoji calls are not channel posts.
        if (req.url === '/api/v10/applications/@me') return res.end(JSON.stringify({ id: '42' }));
        if (req.url === '/api/v10/applications/42/emojis') {
          if (req.method === 'GET') return res.end(JSON.stringify({ items: [] }));
          const { name } = JSON.parse(raw);
          uploadedEmojis.push(name);
          return res.end(JSON.stringify({ id: String(uploadedEmojis.length), name }));
        }
        discordPosts.push({ body: JSON.parse(raw || '{}'), at: Date.now() });
        res.end(JSON.stringify({ id: `msg-${discordPosts.length}` }));
        notifyDiscord();
      });
    });
    discordServer.listen(0, '127.0.0.1');
    await once(discordServer, 'listening');
    const discordPort = (discordServer.address() as { port: number }).port;

    // ---- mock Kalshi WS ----
    wsServer = new WebSocketServer({ port: 0 });
    await once(wsServer, 'listening');
    const wsPort = (wsServer.address() as { port: number }).port;
    wsServer.on('connection', (socket) => {
      wsSocket = socket;
      socket.on('message', (data) => {
        const cmd = JSON.parse(data.toString());
        if (cmd.cmd === 'subscribe') {
          socket.send(JSON.stringify({ id: cmd.id, type: 'subscribed', msg: { channel: 'fill', sid: 1 } }));
        }
      });
    });

    // one historical fill to prove startup backfill (buy 5 YES @ 0.40 on MKT-BF)
    restFills.push({
      fill_id: 'bf-1',
      trade_id: 'bf-1',
      order_id: 'order-backfill',
      ticker: 'MKT-BF',
      market_ticker: 'MKT-BF',
      side: 'yes',
      action: 'buy',
      outcome_side: 'yes',
      book_side: 'bid',
      count_fp: '5.00',
      yes_price_dollars: '0.40',
      no_price_dollars: '0.60',
      is_taker: true,
      fee_cost: '0.03',
      created_time: new Date(backfillFillTs).toISOString(),
    });

    // ---- boot the real app ----
    app = spawn(process.execPath, ['dist/index.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        KALSHI_API_KEY_ID: 'e2e-key',
        KALSHI_PRIVATE_KEY: pem,
        KALSHI_PRIVATE_KEY_PATH: '',
        DISCORD_BOT_TOKEN: 'e2e-bot-token',
        DISCORD_CHANNEL_ID: '123456789012345678',
        ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        DISCORD_GATEWAY_ENABLED: 'false', // no live gateway in the e2e; app runs REST-only
        DISCORD_GUILD_ID: '',
        KALSHI_REST_BASE: `http://127.0.0.1:${restPort}/trade-api/v2`,
        KALSHI_WS_URL: `ws://127.0.0.1:${wsPort}/trade-api/ws/v2`,
        DISCORD_API_BASE: `http://127.0.0.1:${discordPort}/api/v10`,
        DB_PATH: join(tmpDir, 'bets.db'),
        RECONCILE_INTERVAL_SEC: '1',
        LOG_LEVEL: 'debug',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    app.stdout!.on('data', (d) => process.env.E2E_VERBOSE && console.log('[app]', d.toString().trim()));
    app.stderr!.on('data', (d) => console.error('[app:err]', d.toString().trim()));
  }, 30_000);

  afterAll(async () => {
    app?.kill();
    await new Promise((r) => setTimeout(r, 300));
    wsServer?.close();
    await new Promise<void>((r) => restServer?.close(() => r()));
    await new Promise<void>((r) => discordServer?.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('backfills the historical fill and posts it as backfilled', async () => {
    await waitForDiscordPosts(1, 20_000);
    const embed = discordPosts[0]!.body.embeds[0];
    expect(embed.title).toContain('placed a bet');
    expect(embed.footer.text).toContain('MKT-BF');
    expect(embed.description).toContain('backfilled');
    expect(uploadedEmojis).toEqual(['pick_placed', 'pick_hit', 'pick_miss', 'pick_open']);
    expect(dotsOf(discordPosts[0]!)).toEqual(['<:pick_placed:1>']);
    expect(embed.fields.some((f: any) => f.name === 'Sport')).toBe(false);
  }, 25_000);

  it('posts a live WS fill to Discord in under 2 seconds', async () => {
    // wait for the ws connection to exist
    for (let i = 0; i < 100 && !wsSocket; i++) await new Promise((r) => setTimeout(r, 100));
    expect(wsSocket).toBeTruthy();

    const sentAt = Date.now();
    wsSocket!.send(
      JSON.stringify({
        type: 'fill',
        sid: 1,
        msg: {
          trade_id: 'live-1',
          order_id: 'order-live',
          market_ticker: 'MKT-LIVE',
          is_taker: true,
          side: 'yes',
          yes_price_dollars: '0.75',
          count_fp: '10.00',
          fee_cost: '0.07',
          action: 'buy',
          ts: Math.floor(sentAt / 1000),
          ts_ms: sentAt,
          post_position_fp: '10.00',
          purchased_side: 'yes',
        },
      }),
    );

    await waitForDiscordPosts(2, 10_000);
    const post = discordPosts[1]!;
    const embed = post.body.embeds[0];
    expect(embed.title).toContain('placed a bet');
    expect(embed.footer.text).toContain('MKT-LIVE');
    expect(embed.description).not.toContain('backfilled');
    expect(embed.fields.find((f: any) => f.name === 'Stake').value).toBe('$7.57');
    expect(post.at - sentAt).toBeLessThan(2000); // latency target
  }, 15_000);

  it('grades the settlement, posts the WIN, and posts one leaderboard update', async () => {
    restSettlements.push({
      ticker: 'MKT-LIVE',
      event_ticker: 'KXNFLGAME-26SEP08',
      market_result: 'yes',
      yes_count_fp: '10.00',
      yes_total_cost_dollars: '7.50',
      no_count_fp: '0.00',
      no_total_cost_dollars: '0.00',
      revenue: 1000,
      settled_time: new Date().toISOString(),
      fee_cost: '0.00',
    });

    await waitForDiscordPosts(4, 20_000);
    const win = discordPosts.find((p) => p.body.embeds?.[0]?.title?.includes('won'));
    expect(win, 'expected a WIN post').toBeTruthy();
    expect(win!.body.embeds[0].footer.text).toContain('MKT-LIVE');
    expect(win!.body.embeds[0].fields.find((f: any) => f.name === 'Net P&L').value).toBe('+$2.43');
    expect(dotsOf(win!)).toEqual(['<:pick_hit:2>']);

    const lb = discordPosts.filter((p) => p.body.embeds?.[0]?.title?.includes('Leaderboard'));
    expect(lb).toHaveLength(1); // debounced: one leaderboard for the pass
    const fields = lb[0]!.body.embeds[0].fields;
    // multi-user leaderboard groups by user; legacy env => default user "Player 1"
    expect(fields.find((f: any) => f.name.includes('Player 1')).value).toContain('1W');
  }, 25_000);

  it.each([
    { ticker: 'KXMVE-LOST', title: 'lost', result: 'no', revenue: 0, dots: ['<:pick_hit:2>', '<:pick_miss:3>', '<:pick_open:4>'] },
    { ticker: 'KXMVE-WON', title: 'won', result: 'yes', revenue: 1000, dots: ['<:pick_hit:2>', '<:pick_hit:2>'] },
  ])('fills in each leg of a $title parlay', async ({ ticker, title, result, revenue, dots }) => {
    const card = (words: string) =>
      discordPosts.find((p) => p.body.embeds?.[0]?.footer?.text === ticker && p.body.embeds[0].title.includes(words));
    const now = Date.now();
    wsSocket!.send(
      JSON.stringify({
        type: 'fill',
        sid: 1,
        msg: {
          trade_id: `trade-${ticker}`,
          order_id: `order-${ticker}`,
          market_ticker: ticker,
          is_taker: true,
          side: 'yes',
          yes_price_dollars: '0.10',
          count_fp: '10.00',
          fee_cost: '0.01',
          action: 'buy',
          ts: Math.floor(now / 1000),
          ts_ms: now,
          post_position_fp: '10.00',
          purchased_side: 'yes',
        },
      }),
    );
    await vi.waitFor(() => expect(card('placed a bet')).toBeTruthy(), 10_000);
    expect(dotsOf(card('placed a bet')!)).toEqual(dots.map(() => '<:pick_placed:1>'));

    restSettlements.push({
      ticker,
      event_ticker: 'KXMVE',
      market_result: result,
      yes_count_fp: '10.00',
      yes_total_cost_dollars: '1.00',
      no_count_fp: '0.00',
      no_total_cost_dollars: '0.00',
      revenue,
      settled_time: new Date().toISOString(),
      fee_cost: '0.00',
    });
    await vi.waitFor(() => expect(card(title)).toBeTruthy(), 10_000);
    expect(dotsOf(card(title)!)).toEqual(dots);
  }, 25_000);
});
