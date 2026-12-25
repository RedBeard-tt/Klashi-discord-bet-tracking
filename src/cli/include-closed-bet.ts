/**
 * Add bets that settled before a user was tracked, so they count on the leaderboard.
 *
 * A new member is tracked from registration, so a bet that had already settled is
 * missed. This reads that user's Kalshi settlements from the lookback window, skips any
 * market they already have a bet on, and grades the rest from their fills.
 *
 * It only prints what it would add. `--apply` writes the bets, posts each result, and
 * posts the leaderboard. Running it again adds nothing twice and retries a refused post.
 *
 *   railway ssh -- node dist/cli/include-closed-bet.js "Latino Heat" --hours 24
 *   railway ssh -- node dist/cli/include-closed-bet.js "Latino Heat" --hours 24 --apply
 */
import { parseArgs } from 'node:util';
import { Classifier } from '../classify/index.js';
import { loadConfig, type Config } from '../config.js';
import { BetTrackerDb, FillsDoNotMatchError, netPnlMicro, type BetRow } from '../db/index.js';
import { loadLegIcons } from '../discord/legIcons.js';
import { DiscordPoster } from '../discord/poster.js';
import { DiscordRest } from '../discord/rest.js';
import { findClosedMarkets } from '../includeClosedBet.js';
import { KalshiClient } from '../kalshi/client.js';
import { LeaderboardService } from '../leaderboard.js';
import { formatCc, formatMicroUsd } from '../money.js';
import { postResult } from '../postResult.js';

const USAGE = 'Usage: include-closed-bet <user name> [--hours 24] [--apply]';

function findUser(cfg: Config, db: BetTrackerDb, wanted: string): { name: string; client: KalshiClient } {
  const users = [
    ...cfg.users,
    ...db.getRegisteredUsers().map((u) => ({ name: u.name, apiKeyId: u.api_key_id, privateKeyPem: u.private_key_pem })),
  ];
  const user = users.find((u) => u.name.toLowerCase() === wanted.toLowerCase());
  if (!user) throw new Error(`no tracked user named "${wanted}"`);
  const { name, apiKeyId, privateKeyPem } = user;
  return { name, client: new KalshiClient({ restBase: cfg.kalshiRestBase, apiKeyId, privateKeyPem, timeoutMs: 20_000 }) };
}

function describe(bet: BetRow): string {
  return `  ${bet.side.toUpperCase()} ${formatCc(bet.qty_cc)} cost ${formatMicroUsd(bet.cost_micro)} net ${formatMicroUsd(netPnlMicro(bet))} ${bet.status}`;
}

async function run(cfg: Config, db: BetTrackerDb, wanted: string, hours: number, apply: boolean): Promise<boolean> {
  const { name, client } = findUser(cfg, db, wanted);
  const untilSec = db.getSettlementsCursorTs(name);
  if (untilSec <= 0) throw new Error(`${name} has not been started by the tracker yet`);
  const sinceSec = untilSec - hours * 3600;
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  console.log(`${name}: markets settled from ${iso(sinceSec)} to ${iso(untilSec)}, where the tracker takes over`);

  const { settledTickers, untracked } = await findClosedMarkets(client, db, name, sinceSec, untilSec);
  let added = 0;
  let ok = true;
  for (const { settlement, fills } of untracked) {
    try {
      const bets = apply ? db.importClosedMarket(name, settlement, fills) : db.previewClosedMarket(name, settlement, fills);
      added += bets.length;
      console.log(`${settlement.ticker} settled ${settlement.settled_time}`);
      for (const bet of bets) console.log(describe(bet));
    } catch (err) {
      if (!(err instanceof FillsDoNotMatchError)) throw err;
      ok = false;
      console.error(`skipped ${err.message}`);
    }
  }
  console.log(`${settledTickers.size} settled market(s), ${added} bet(s) ${apply ? 'added' : 'to add. Nothing was written; add --apply to write them'}`);
  if (!apply) return ok;

  const rest = new DiscordRest({ botToken: cfg.discordBotToken, apiBase: cfg.discordApiBase, store: db });
  const poster = new DiscordPoster({ rest, channelId: cfg.discordChannelId, postingEnabled: cfg.discordPostingEnabled });
  const unposted = db.getUnpostedResults().filter((b) => b.user_name === name && settledTickers.has(b.market_ticker));
  if (added === 0 && unposted.length === 0) return ok;
  if (!cfg.discordPostingEnabled) {
    console.log('Discord posting is off, so nothing was posted');
    return ok;
  }

  const deps = { db, poster, client, classifier: new Classifier(client, db), legIcons: await loadLegIcons({ rest }) };
  for (const bet of unposted) {
    if (await postResult(deps, bet)) continue;
    ok = false;
    console.error(`the result for ${bet.market_ticker} did not post; run this again to retry`);
  }
  if (!(await new LeaderboardService(db, poster).postNow())) {
    ok = false;
    console.error('the leaderboard did not post; retry with /leaderboard');
  }
  return ok;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { hours: { type: 'string', default: '24' }, apply: { type: 'boolean', default: false } },
});
const wanted = positionals.join(' ').trim();
const hours = Number(values.hours);
if (!wanted || !Number.isInteger(hours) || hours < 1) {
  console.error(USAGE);
  process.exit(1);
}

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
try {
  if (!(await run(cfg, db, wanted, hours, values.apply))) process.exitCode = 1;
} finally {
  db.close();
}
