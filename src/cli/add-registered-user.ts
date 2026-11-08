/**
 * Register Kalshi accounts while /register is unavailable.
 *
 * With no arguments it asks for each field, then offers to add another user.
 * Run it inside the deployed container so ENCRYPTION_KEY and the volume database
 * are the production ones:
 *
 *   railway ssh -- node dist/cli/add-registered-user.js
 *
 * Flags skip the questions. Kalshi is asked to accept the key before anything is
 * stored. Restart the service afterwards; this process does not pick the rows up.
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { loadConfig, type Config } from '../config.js';
import { BetTrackerDb } from '../db/index.js';
import { normalizePem } from '../discord/bot.js';
import { KalshiClient } from '../kalshi/client.js';
import {
  addRegisteredUser,
  completePem,
  promptAccountFields,
  readPastedPem,
  type AddRegisteredUserInput,
} from './addRegisteredUser.js';

const USAGE = `Usage: node dist/cli/add-registered-user.js
       node dist/cli/add-registered-user.js --name <name> --discord-id <snowflake> --key-id <uuid> [--pem-file <path>]

With no arguments, the command asks for the name, Discord user id, Kalshi key id,
and private key, then asks whether to add another user. Nothing is stored if
Kalshi rejects the key.`;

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

/** Returns false when the key was refused or the name belongs to an env account. */
async function storeUser(cfg: Config, db: BetTrackerDb, input: AddRegisteredUserInput): Promise<boolean> {
  const name = input.name.trim();
  if (cfg.users.some((user) => user.name === name)) {
    console.error(
      `${name} is already a USER_<n> account. A registered row with that name would replace it at boot, so nothing was stored.`,
    );
    return false;
  }

  const repaired = completePem(input.privateKeyPem);
  if (!repaired) {
    console.error('That is not a private key, so nothing was stored. Paste the whole file, including the BEGIN and END lines.');
    return false;
  }
  const pem = normalizePem(repaired);
  console.log('Checking that key with Kalshi...');
  try {
    const client = new KalshiClient({
      restBase: cfg.kalshiRestBase,
      apiKeyId: input.apiKeyId.trim(),
      privateKeyPem: pem,
      maxRetries: 1,
      fetchImpl: (url, init) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20_000);
        return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
      },
    });
    await client.getBalance();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const readable = /DECODER routines::unsupported/.test(detail)
      ? 'The pasted key lost its line breaks and could not be read.'
      : err instanceof Error && err.name === 'AbortError'
        ? 'Kalshi did not answer within 20 seconds.'
        : detail;
    console.error(`That key was not stored. ${readable}`);
    return false;
  }

  const result = addRegisteredUser(db, { ...input, privateKeyPem: pem });
  const keyPrefix = input.apiKeyId.trim().slice(0, 8) || '(empty)';
  const history = result.resumesHistory
    ? 'existing bets and the fills cursor are kept'
    : 'no earlier cursor, so tracking starts from the next boot';
  const rejection = result.clearedRejection ? ' Cleared the earlier key rejection, so this key is tried again.' : '';
  console.log(
    `${result.replaced ? 'Updated' : 'Added'} ${result.name} (key id starts with ${keyPrefix}). ${history}.${rejection}`,
  );
  return true;
}

async function askUsers(cfg: Config, db: BetTrackerDb): Promise<number> {
  let added = 0;
  for (;;) {
    const rl = createInterface({ input: stdin, output: stdout });
    const fields = await promptAccountFields((question) => rl.question(question));
    // Drop the line reader before the paste. It only delivers a line after Enter, so a
    // pasted key with no trailing newline sits there forever and looks frozen.
    rl.close();
    console.log('Paste the private key, including the BEGIN and END lines.');
    stdin.resume();
    const privateKeyPem = await readPastedPem(stdin);
    stdin.pause();
    if (await storeUser(cfg, db, { ...fields, privateKeyPem })) added++;
    const againRl = createInterface({ input: stdin, output: stdout });
    const again = (await againRl.question('Add another user? [y/N] ')).trim().toLowerCase();
    againRl.close();
    if (again !== 'y' && again !== 'yes') break;
  }
  return added;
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
const flagged = typeof name === 'string' || typeof discordId === 'string' || typeof keyId === 'string';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
try {
  if (!flagged) {
    if (!stdin.isTTY) {
      console.error(USAGE);
      process.exit(1);
    }
    const added = await askUsers(cfg, db);
    console.log(
      added > 0
        ? 'Restart the service to start tracking. Slash commands are not involved.'
        : 'No users stored.',
    );
  } else {
    if (typeof name !== 'string' || typeof discordId !== 'string' || typeof keyId !== 'string') {
      console.error(USAGE);
      process.exit(1);
    }
    const pem = normalizePem(await readPem(typeof pemFile === 'string' ? pemFile : undefined));
    const stored = await storeUser(cfg, db, { name, discordUserId: discordId, apiKeyId: keyId, privateKeyPem: pem });
    if (!stored) process.exit(1);
    console.log('Restart the service to start tracking. Slash commands are not involved.');
  }
} finally {
  db.close();
}
