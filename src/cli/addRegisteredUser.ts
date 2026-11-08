/**
 * Write one registered user the way /register does, for when the Discord gateway
 * is down and slash commands cannot run. The row is encrypted with the same key.
 * A rejection mark for that name is cleared, so a key id Kalshi refused earlier
 * gets tried again on the next boot instead of being skipped in silence.
 *
 * The running process does not reload registered users. A restart is what starts tracking.
 */
import type { BetTrackerDb } from '../db/index.js';
import { normalizePem } from '../discord/bot.js';
import { clearRejectedKey } from '../rejectedKeys.js';

export interface AddRegisteredUserInput {
  discordUserId: string;
  name: string;
  apiKeyId: string;
  privateKeyPem: string;
  nowMs?: number;
}

export interface AddRegisteredUserResult {
  name: string;
  replaced: boolean;
  clearedRejection: boolean;
  /** This name already has a fills cursor, so boot backfills instead of treating it as new. */
  resumesHistory: boolean;
}

export function addRegisteredUser(db: BetTrackerDb, input: AddRegisteredUserInput): AddRegisteredUserResult {
  const discordUserId = input.discordUserId.trim();
  if (!/^\d{17,20}$/.test(discordUserId)) {
    throw new Error(
      'Discord user id must be a snowflake (17-20 digits). Enable Developer Mode, right-click the person, and choose Copy User ID.',
    );
  }
  const requestedName = input.name.trim();
  if (!requestedName) throw new Error('Name is required.');
  const apiKeyId = input.apiKeyId.trim();
  if (!apiKeyId) throw new Error('Kalshi API key id is required.');
  const privateKeyPem = normalizePem(input.privateKeyPem);

  const existing = db.getRegisteredUserByDiscordId(discordUserId);
  const taken = db.getRegisteredUsers().find((user) => user.name === requestedName);
  if (taken && taken.discord_user_id !== discordUserId) {
    throw new Error(`${requestedName} is already registered to a different Discord user. Pick another name.`);
  }
  // Re-registering keeps the established name, so leaderboard history stays attached.
  const name = existing ? existing.name : requestedName;

  const clearedRejection = db.getMeta(`rejected_key_id:${name}`) !== undefined;
  db.upsertRegisteredUser({
    discord_user_id: discordUserId,
    name,
    api_key_id: apiKeyId,
    private_key_pem: privateKeyPem,
    registered_at: input.nowMs ?? Date.now(),
  });
  clearRejectedKey(name, db);

  return {
    name,
    replaced: Boolean(existing),
    clearedRejection,
    resumesHistory: db.getFillsCursorTsMs(name) > 0,
  };
}
