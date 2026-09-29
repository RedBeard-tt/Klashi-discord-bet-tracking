import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const validEncryptionKey = randomBytes(32).toString('base64');

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

const pem2 = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

/** Minimal shared env; per-user vars are layered on per test. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    DISCORD_BOT_TOKEN: 'bot-token',
    DISCORD_CHANNEL_ID: '123456789012345678',
    ENCRYPTION_KEY: validEncryptionKey,
  };
}

describe('loadConfig multi-user', () => {
  it('parses numbered users in order until a gap', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      USER_1_NAME: 'Alice',
      USER_1_KALSHI_API_KEY_ID: 'key-a',
      USER_1_KALSHI_PRIVATE_KEY: pem,
      USER_2_NAME: 'Bob',
      USER_2_KALSHI_API_KEY_ID: 'key-b',
      USER_2_KALSHI_PRIVATE_KEY: pem2,
      // gap at USER_3; USER_4 must be ignored
      USER_4_NAME: 'Zoe',
      USER_4_KALSHI_API_KEY_ID: 'key-z',
      USER_4_KALSHI_PRIVATE_KEY: pem,
    });
    expect(cfg.users.map((u) => u.name)).toEqual(['Alice', 'Bob']);
    expect(cfg.users[0]!.apiKeyId).toBe('key-a');
    expect(cfg.users[1]!.apiKeyId).toBe('key-b');
    expect(cfg.users[0]!.privateKeyPem).toContain('PRIVATE KEY');
  });

  it('rejects duplicate user names', () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        USER_1_NAME: 'Same',
        USER_1_KALSHI_API_KEY_ID: 'key-a',
        USER_1_KALSHI_PRIVATE_KEY: pem,
        USER_2_NAME: 'Same',
        USER_2_KALSHI_API_KEY_ID: 'key-b',
        USER_2_KALSHI_PRIVATE_KEY: pem2,
      }),
    ).toThrow(/Duplicate user name/);
  });

  it('names the exact missing var when a user block is incomplete', () => {
    expect(() =>
      loadConfig({
        ...baseEnv(),
        USER_1_KALSHI_API_KEY_ID: 'key-a',
        USER_1_KALSHI_PRIVATE_KEY: pem,
        // missing USER_1_NAME
      }),
    ).toThrow(/USER_1_NAME is required/);

    expect(() =>
      loadConfig({
        ...baseEnv(),
        USER_1_NAME: 'Alice',
        USER_1_KALSHI_API_KEY_ID: 'key-a',
        // missing private key
      }),
    ).toThrow(/USER_1_KALSHI_PRIVATE_KEY/);
  });

  it('builds a single user from legacy vars (default name Player 1)', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      KALSHI_API_KEY_ID: 'legacy-key',
      KALSHI_PRIVATE_KEY: pem,
    });
    expect(cfg.users).toHaveLength(1);
    expect(cfg.users[0]!.name).toBe('Player 1');
    expect(cfg.users[0]!.apiKeyId).toBe('legacy-key');
  });

  it('honors USER_NAME override for the legacy single user', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      KALSHI_API_KEY_ID: 'legacy-key',
      KALSHI_PRIVATE_KEY: pem,
      USER_NAME: 'Solo',
    });
    expect(cfg.users[0]!.name).toBe('Solo');
  });

  it('prefers numbered users over legacy vars when both are present', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      KALSHI_API_KEY_ID: 'legacy-key',
      KALSHI_PRIVATE_KEY: pem,
      USER_1_NAME: 'Alice',
      USER_1_KALSHI_API_KEY_ID: 'key-a',
      USER_1_KALSHI_PRIVATE_KEY: pem,
    });
    expect(cfg.users.map((u) => u.name)).toEqual(['Alice']);
  });

  it('allows zero env users (everyone registers via Discord)', () => {
    const cfg = loadConfig(baseEnv());
    expect(cfg.users).toEqual([]);
    expect(cfg.discordGatewayEnabled).toBe(true); // default on
    expect(cfg.discordPostingEnabled).toBe(true); // default on
  });

  it('parses the optional Discord gateway settings', () => {
    const cfg = loadConfig({
      ...baseEnv(),
      DISCORD_GUILD_ID: '987654321098765432',
      DISCORD_GATEWAY_ENABLED: 'false',
      DISCORD_POSTING_ENABLED: 'false',
    });
    expect(cfg.discordGuildId).toBe('987654321098765432');
    expect(cfg.discordGatewayEnabled).toBe(false);
    expect(cfg.discordPostingEnabled).toBe(false);
  });

  it('rejects a malformed DISCORD_GUILD_ID', () => {
    expect(() => loadConfig({ ...baseEnv(), DISCORD_GUILD_ID: 'not-a-snowflake' })).toThrow(/DISCORD_GUILD_ID/);
  });
});

describe('loadConfig ENCRYPTION_KEY', () => {
  it('parses a valid base64 32-byte key into a 32-byte Buffer', () => {
    const cfg = loadConfig(baseEnv());
    expect(cfg.encryptionKey).toBeInstanceOf(Buffer);
    expect(cfg.encryptionKey.length).toBe(32);
  });

  it('rejects a missing ENCRYPTION_KEY', () => {
    const env = baseEnv();
    delete env.ENCRYPTION_KEY;
    expect(() => loadConfig(env)).toThrow(/ENCRYPTION_KEY/);
  });

  it('rejects a key that does not decode to 32 bytes', () => {
    expect(() => loadConfig({ ...baseEnv(), ENCRYPTION_KEY: Buffer.from('too short').toString('base64') })).toThrow(
      /ENCRYPTION_KEY must decode to exactly 32 bytes/,
    );
  });
});
