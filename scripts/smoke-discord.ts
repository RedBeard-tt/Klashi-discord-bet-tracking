/** Posts a test embed to the configured Discord channel. */
import { loadConfig } from '../src/config.js';
import { DiscordPoster } from '../src/discord/poster.js';
import { opsAlertEmbed } from '../src/discord/embeds.js';

const cfg = loadConfig();
const poster = new DiscordPoster({ botToken: cfg.discordBotToken, channelId: cfg.discordChannelId });
const id = await poster.post(opsAlertEmbed('Bet tracker smoke test - if you can read this, Discord posting works.'));
if (!id) {
  console.error('Post failed - check token, channel ID, and bot permissions.');
  process.exit(1);
}
console.log(`Posted test message ${id}. Discord smoke OK`);
