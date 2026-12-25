/** CLI: post the current leaderboard to Discord immediately. `npm run leaderboard` */
import { loadConfig } from '../config.js';
import { BetTrackerDb } from '../db/index.js';
import { DiscordPoster } from '../discord/poster.js';
import { DiscordRest } from '../discord/rest.js';
import { LeaderboardService, computeLeaderboard } from '../leaderboard.js';
import { formatMicroUsd } from '../money.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
const rows = computeLeaderboard(db);

console.log('Current leaderboard:');
for (const r of rows) {
  console.log(`  ${r.user_name}: ${r.wins}W-${r.losses}L${r.pushes ? `-${r.pushes}P` : ''} net ${formatMicroUsd(r.net_micro)}`);
}

const poster = new DiscordPoster({
  rest: new DiscordRest({ botToken: cfg.discordBotToken, apiBase: cfg.discordApiBase, store: db }),
  channelId: cfg.discordChannelId,
});
const service = new LeaderboardService(db, poster);
const id = await service.postNow();
db.close();
if (!id) {
  console.error('Leaderboard post failed - check Discord credentials/permissions.');
  process.exit(1);
}
console.log(`Posted leaderboard message ${id}`);
