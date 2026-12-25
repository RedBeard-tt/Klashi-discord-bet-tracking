/** Posts a test embed to the configured Discord channel. */
import { loadConfig } from '../src/config.js';
import { BetTrackerDb } from '../src/db/index.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { DiscordRest } from '../src/discord/rest.js';
import { opsAlertEmbed } from '../src/discord/embeds.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey); // holds any rate-limit pause
const poster = new DiscordPoster({
  rest: new DiscordRest({ botToken: cfg.discordBotToken, apiBase: cfg.discordApiBase, store: db }),
  channelId: cfg.discordChannelId,
});
const id = await poster.post(opsAlertEmbed('Bet tracker smoke test - if you can read this, Discord posting works.'));
if (!id) {
  console.error('Post failed - check token, channel ID, and bot permissions.');
  process.exit(1);
}
console.log(`Posted test message ${id}. Discord smoke OK`);
