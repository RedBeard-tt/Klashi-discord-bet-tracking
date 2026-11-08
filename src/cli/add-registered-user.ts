/**
 * Register one Kalshi account while /register is unavailable.
 *
 * Run inside the deployed container so ENCRYPTION_KEY and the volume database
 * are the production ones. A local run writes a local database.
 *
 *   railway ssh -- node dist/cli/add-registered-user.js \
 *     --name Alex --discord-id 123456789012345678 \
 *     --key-id <uuid> --pem-file /tmp/alex.pem
 *
 * Kalshi is asked to accept the key before anything is stored. Restart the
 * service afterwards; this process does not pick the row up on its own.
 */
import { readFileSync } from 'node:fs';
import { stdin } from 'node:process';
import { loadConfig } from '../config.js';
import { BetTrackerDb } from '../db/index.js';
import { normalizePem } from '../discord/bot.js';
import { KalshiClient } from '../kalshi/client.js';
import { addRegisteredUser } from './addRegisteredUser.js';

const USAGE = `Usage: node dist/cli/add-registered-user.js --name <name> --discord-id <snowflake> --key-id <uuid> [--pem-file <path>]

The PEM is read from --pem-file, or from stdin when that flag is omitted.
Nothing is stored if Kalshi rejects the key.`;

function parseArgs(argv: string[]): Map<string, string | true> {
  const args = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument ${arg}`);
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args.set(key, true);
    } else {
      args.set(key, next);
      i++;
    }
  }
  return args;
}

async function readPem(path: string | undefined): Promise<string> {
  if (path) return readFileSync(path, 'utf8');
  if (stdin.isTTY) throw new Error('Pass --pem-file, or pipe the PEM on stdin.');
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const args = parseArgs(process.argv.slice(2));
if (args.get('help') === true) {
  console.log(USAGE);
  process.exit(0);
}

const name = args.get('name');
const discordId = args.get('discord-id');
const keyId = args.get('key-id');
const pemFile = args.get('pem-file');
if (typeof name !== 'string' || typeof discordId !== 'string' || typeof keyId !== 'string') {
  console.error(USAGE);
  process.exit(1);
}

const pem = normalizePem(await readPem(typeof pemFile === 'string' ? pemFile : undefined));
const cfg = loadConfig();
if (cfg.users.some((user) => user.name === name.trim())) {
  console.error(
    `${name} is already a USER_<n> account. A registered row with that name would replace it at boot, so nothing was stored.`,
  );
  process.exit(1);
}

const client = new KalshiClient({
  restBase: cfg.kalshiRestBase,
  apiKeyId: keyId.trim(),
  privateKeyPem: pem,
  maxRetries: 1,
});
try {
  await client.getBalance();
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`Kalshi rejected that key, so nothing was stored. ${detail}`);
  process.exit(1);
}

const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
try {
  const result = addRegisteredUser(db, {
    name,
    discordUserId: discordId,
    apiKeyId: keyId,
    privateKeyPem: pem,
  });
  const keyPrefix = keyId.trim().slice(0, 8) || '(empty)';
  const history = result.resumesHistory
    ? 'existing bets and the fills cursor are kept'
    : 'no earlier cursor, so tracking starts from the next boot';
  const rejection = result.clearedRejection ? ' Cleared the earlier key rejection, so this key is tried again.' : '';
  console.log(
    `${result.replaced ? 'Updated' : 'Added'} ${result.name} (key id starts with ${keyPrefix}). ${history}.${rejection}`,
  );
  console.log('Restart the service to start tracking. Slash commands are not involved.');
} finally {
  db.close();
}
