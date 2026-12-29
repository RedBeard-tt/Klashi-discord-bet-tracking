/**
 * Posts sample cards to the configured Discord
 * channel so the layout can be judged in situ. Uses fake data - no bet is stored.
 */
import { loadConfig } from '../src/config.js';
import { BetTrackerDb } from '../src/db/index.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { DiscordRest } from '../src/discord/rest.js';
import { leaderboardEmbed, newBetEmbed, settlementEmbed } from '../src/discord/embeds.js';
import { loadPickDots } from '../src/discord/pickDots.js';
import type { BetRow } from '../src/db/index.js';
import type { MarketInfo } from '../src/classify/index.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey); // holds any rate-limit pause
const rest = new DiscordRest({ botToken: cfg.discordBotToken, apiBase: cfg.discordApiBase, store: db });
const poster = new DiscordPoster({ rest, channelId: cfg.discordChannelId });
const dots = await loadPickDots({ rest });

// Real combo title from production (2026-07-07 fill)
const comboMarket: MarketInfo = {
  marketTicker: 'KXMVESPORTSMULTIGAMEEXTENDED-S20267165D0D5C8B-2BFAF07AA29',
  marketTitle:
    'yes Reg Time: Both Teams To Score,yes Ousmane Dembele: 1+,no Goal Diff Reg Time: France wins by more than 1.5 goals',
  sport: 'Other Sports',
  isSport: true,
  source: 'fallback',
};

const comboBet: BetRow = {
  order_id: 'preview-1',
  user_name: cfg.users[0]?.name ?? 'Player 1',
  market_ticker: comboMarket.marketTicker,
  side: 'yes',
  qty_cc: 3623,
  open_qty_cc: 3623,
  cost_micro: 4_709_900, // 36.23 x $0.13
  fees_micro: 290_100,
  realized_pnl_micro: 0,
  status: 'open',
  first_fill_ts_ms: Date.now(),
  last_fill_ts_ms: Date.now(),
  posted_at: null,
  settled_at: null,
  created_at: Date.now(),
} as BetRow;

console.log('Posting preview: new bet (combo)...');
await poster.post(newBetEmbed(comboBet, comboMarket, { dots }));

console.log('Posting preview: settlement win...');
await poster.post(
  settlementEmbed(
    { ...comboBet, status: 'settled_win', open_qty_cc: 0, realized_pnl_micro: 31_520_100 + 290_100 },
    comboMarket,
    ['hit', 'hit', 'hit'],
    dots,
  ),
);

console.log('Posting preview: lost parlay (hit, miss, no result)...');
await poster.post(
  settlementEmbed(
    { ...comboBet, status: 'settled_loss', open_qty_cc: 0, realized_pnl_micro: -4_709_900 },
    comboMarket,
    ['hit', 'miss', null],
    dots,
  ),
);

console.log('Posting preview: leaderboard...');
await poster.post(
  leaderboardEmbed([
    { user_name: comboBet.user_name, wins: 4, losses: 2, pushes: 1, net_micro: 23_400_000, bets: 7 },
    { user_name: 'Friend', wins: 3, losses: 3, pushes: 0, net_micro: -5_250_000, bets: 6 },
  ]),
);

await poster.flush();
console.log('Previews posted - check the Discord channel.');
