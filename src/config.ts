import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { parseEncryptionKey } from './crypto.js';

const ENDPOINTS = {
  prod: {
    rest: 'https://external-api.kalshi.com/trade-api/v2',
    ws: 'wss://external-api-ws.kalshi.com/trade-api/ws/v2',
  },
  demo: {
    rest: 'https://external-api.demo.kalshi.co/trade-api/v2',
    ws: 'wss://external-api-ws.demo.kalshi.co/trade-api/ws/v2',
  },
} as const;

// Shared (non per-user) config. Per-user credentials are scanned separately because
// their env var names are dynamic (USER_1_*, USER_2_*, ...).
const envSchema = z.object({
  // Trimmed: a token pasted into Railway with a trailing newline is refused by
  // Discord with the same 401 as a reset one.
  DISCORD_BOT_TOKEN: z.string().trim().min(1, 'DISCORD_BOT_TOKEN is required'),
  DISCORD_CHANNEL_ID: z.string().regex(/^\d{17,20}$/, 'DISCORD_CHANNEL_ID must be a numeric snowflake ID (17-20 digits)'),
  // Optional guild id: when set, slash commands register to that guild (instant);
  // otherwise they register globally (up to ~1h to propagate).
  DISCORD_GUILD_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().regex(/^\d{17,20}$/, 'DISCORD_GUILD_ID must be a numeric snowflake ID (17-20 digits)').optional(),
  ),
  // Gateway (slash commands) toggle. Off disables the discord.js login entirely
  // (used by the e2e test); bet posting via REST works either way.
  DISCORD_GATEWAY_ENABLED: z
    .preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true'))
    .transform((v) => v === 'true'),
  // Channel message posting kill-switch. Off skips all REST message creates (bets,
  // settlements, leaderboard, alerts) so Discord rate limits can cool down.
  DISCORD_POSTING_ENABLED: z
    .preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true'))
    .transform((v) => v === 'true'),
  KALSHI_ENV: z.enum(['prod', 'demo']).default('prod'),
  // endpoint overrides (tests / unusual setups); default from KALSHI_ENV
  KALSHI_REST_BASE: z.string().url().optional(),
  KALSHI_WS_URL: z.string().url().optional(),
  DISCORD_API_BASE: z.string().url().default('https://discord.com/api/v10'),
  DB_PATH: z.string().default('data/bets.db'),
  RECONCILE_INTERVAL_SEC: z.coerce.number().int().positive().default(300),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // Baked into the image by the Dockerfile. Unset locally, where release-note.json
  // is the empty placeholder and startup posts nothing.
  RELEASE_NOTE_PATH: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  // Encrypts private_key_pem at rest for Discord-registered users (migration 003).
  // 32 random bytes, base64-encoded: openssl rand -base64 32. Keep this OUT of the
  // SQLite volume/backup - the whole point is that DB access alone isn't enough.
  ENCRYPTION_KEY: z.string().min(1, 'ENCRYPTION_KEY is required. Generate one with: openssl rand -base64 32'),
});

export interface UserConfig {
  name: string;
  apiKeyId: string;
  privateKeyPem: string;
}

export interface Config {
  users: UserConfig[];
  kalshiRestBase: string;
  kalshiWsUrl: string;
  kalshiEnv: 'prod' | 'demo';
  discordBotToken: string;
  discordChannelId: string;
  discordGuildId?: string;
  discordGatewayEnabled: boolean;
  discordPostingEnabled: boolean;
  discordApiBase: string;
  dbPath: string;
  reconcileIntervalSec: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  encryptionKey: Buffer;
  releaseNotePath: string;
}

/** Resolve a private key from either inline PEM contents or a file path. */
function resolvePem(
  pemInline: string | undefined,
  pemPath: string | undefined,
  labelInline: string,
  labelPath: string,
): string {
  let pem: string;
  if (pemPath) {
    try {
      pem = readFileSync(pemPath, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read ${labelPath} (${pemPath}): ${(err as Error).message}`);
    }
  } else if (pemInline) {
    // Railway env vars often store newlines as literal \n
    pem = pemInline.replace(/\\n/g, '\n');
  } else {
    throw new Error(`Provide ${labelPath} (file path) or ${labelInline} (PEM contents).`);
  }
  if (!pem.includes('PRIVATE KEY')) {
    throw new Error(`${labelPath || labelInline}: key does not look like a PEM file (missing "PRIVATE KEY" header).`);
  }
  return pem;
}

/** Blank strings are treated as unset (e.g. the e2e test clears KALSHI_PRIVATE_KEY_PATH). */
function val(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v === '' ? undefined : v;
}

/** Build the user list from numbered USER_<n>_* blocks, or the legacy single-user vars. */
function loadUsers(env: NodeJS.ProcessEnv): UserConfig[] {
  const users: UserConfig[] = [];

  if (val(env, 'USER_1_KALSHI_API_KEY_ID') !== undefined) {
    // Numbered format: scan n = 1, 2, 3, ... until a gap (missing API key id).
    for (let n = 1; ; n++) {
      const apiKeyId = val(env, `USER_${n}_KALSHI_API_KEY_ID`);
      if (apiKeyId === undefined) break;
      const name = val(env, `USER_${n}_NAME`);
      if (name === undefined) throw new Error(`USER_${n}_NAME is required (name for user ${n}).`);
      const pem = resolvePem(
        val(env, `USER_${n}_KALSHI_PRIVATE_KEY`),
        val(env, `USER_${n}_KALSHI_PRIVATE_KEY_PATH`),
        `USER_${n}_KALSHI_PRIVATE_KEY`,
        `USER_${n}_KALSHI_PRIVATE_KEY_PATH`,
      );
      users.push({ name, apiKeyId, privateKeyPem: pem });
    }
  } else if (val(env, 'KALSHI_API_KEY_ID') !== undefined) {
    // Legacy single-user format.
    const pem = resolvePem(
      val(env, 'KALSHI_PRIVATE_KEY'),
      val(env, 'KALSHI_PRIVATE_KEY_PATH'),
      'KALSHI_PRIVATE_KEY',
      'KALSHI_PRIVATE_KEY_PATH',
    );
    users.push({ name: val(env, 'USER_NAME') ?? 'Player 1', apiKeyId: env.KALSHI_API_KEY_ID as string, privateKeyPem: pem });
  }

  // Zero env users is valid: everyone can register themselves via Discord slash
  // commands. Only the shared Discord vars (validated by envSchema) are required.
  const names = new Set<string>();
  for (const u of users) {
    if (names.has(u.name)) throw new Error(`Duplicate user name "${u.name}" - each USER_<n>_NAME must be unique.`);
    names.add(u.name);
  }
  return users;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}\nSee .env.example for the full list.`);
  }
  const e = parsed.data;

  const users = loadUsers(env);

  const endpoints = ENDPOINTS[e.KALSHI_ENV];
  return {
    users,
    kalshiRestBase: e.KALSHI_REST_BASE ?? endpoints.rest,
    kalshiWsUrl: e.KALSHI_WS_URL ?? endpoints.ws,
    kalshiEnv: e.KALSHI_ENV,
    discordBotToken: e.DISCORD_BOT_TOKEN,
    discordChannelId: e.DISCORD_CHANNEL_ID,
    discordGuildId: e.DISCORD_GUILD_ID,
    discordGatewayEnabled: e.DISCORD_GATEWAY_ENABLED,
    discordPostingEnabled: e.DISCORD_POSTING_ENABLED,
    discordApiBase: e.DISCORD_API_BASE,
    dbPath: e.DB_PATH,
    reconcileIntervalSec: e.RECONCILE_INTERVAL_SEC,
    logLevel: e.LOG_LEVEL,
    encryptionKey: parseEncryptionKey(e.ENCRYPTION_KEY),
    releaseNotePath: e.RELEASE_NOTE_PATH ?? 'release-note.json',
  };
}
