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

/**
 * Turn a pasted key back into a PEM. A paste through SSH often arrives with the
 * line breaks stripped or replaced by carriage returns, and OpenSSL then reports
 * `DECODER routines::unsupported` for text that is still the right key.
 */
export function completePem(raw: string): string | undefined {
  let text = raw.replace(/^\uFEFF/, '').replace(/\\n/g, '\n').replace(/\r/g, '\n').trim();
  text = text.replace(/^['"]+|['"]+$/g, '');
  text = text.replace(/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/g, '\n$1\n');
  text = text.replace(/(-----END [A-Z0-9 ]*PRIVATE KEY-----)/g, '\n$1\n');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const begin = lines.findIndex((line) => line.startsWith('-----BEGIN '));
  const end = lines.findIndex((line) => line.startsWith('-----END '));
  if (begin < 0 || end <= begin) return undefined;
  const body = lines
    .slice(begin + 1, end)
    .join('')
    .replace(/\s+/g, '');
  if (!body) return undefined;
  return `${lines[begin]}\n${body}\n${lines[end]}`;
}

/**
 * Ask for one user. `ask` is one line at a time, which is what a pasted PEM arrives as.
 * Invalid answers are asked again.
 */
export async function promptRegisteredUser(
  ask: (question: string) => Promise<string>,
): Promise<AddRegisteredUserInput> {
  const name = await askUntil(ask, 'Display name: ', (value) => value.trim().length > 0);
  const discordUserId = await askUntil(
    ask,
    'Discord user id (right-click the person, Copy User ID): ',
    (value) => /^\d{17,20}$/.test(value.trim()),
    'That needs to be the 17-20 digit id. ',
  );
  const apiKeyId = await askUntil(ask, 'Kalshi API key id: ', (value) => value.trim().length > 0);

  const lines: string[] = [];
  let pem: string | undefined;
  while (pem === undefined) {
    if (lines.length > 100) throw new Error('No END PRIVATE KEY line found in what was pasted.');
    const line = await ask(lines.length === 0 ? 'Paste the private key, including the BEGIN and END lines:\n' : '');
    lines.push(line);
    pem = completePem(lines.join('\n'));
  }

  return { name: name.trim(), discordUserId: discordUserId.trim(), apiKeyId: apiKeyId.trim(), privateKeyPem: pem };
}

async function askUntil(
  ask: (question: string) => Promise<string>,
  question: string,
  accept: (value: string) => boolean,
  retryPrefix = '',
): Promise<string> {
  let value = await ask(question);
  while (!accept(value)) value = await ask(`${retryPrefix}${question}`);
  return value;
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
