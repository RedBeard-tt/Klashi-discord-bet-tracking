import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { addRegisteredUser, completePem, promptRegisteredUser, readPastedPem } from '../src/cli/addRegisteredUser.js';
import { BetTrackerDb } from '../src/db/index.js';

const PEM = '-----BEGIN PRIVATE KEY-----\naaa\n-----END PRIVATE KEY-----';
const DISCORD_ID = '123456789012345678';

function add(db: BetTrackerDb, overrides: Partial<Parameters<typeof addRegisteredUser>[1]> = {}) {
  return addRegisteredUser(db, {
    discordUserId: DISCORD_ID,
    name: 'Alex',
    apiKeyId: 'key-aaa-111',
    privateKeyPem: PEM,
    nowMs: 1_700_000_000_000,
    ...overrides,
  });
}

describe('addRegisteredUser', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('stores the key encrypted and readable back', () => {
    const result = add(db);
    expect(result).toMatchObject({ name: 'Alex', replaced: false, clearedRejection: false, resumesHistory: false });

    const stored = db.getRegisteredUserByDiscordId(DISCORD_ID)!;
    expect(stored.private_key_pem).toBe(PEM);
    expect(stored.api_key_id).toBe('key-aaa-111');

    const raw = db.db.prepare('SELECT private_key_pem FROM registered_users').get() as { private_key_pem: string };
    expect(raw.private_key_pem).not.toContain('PRIVATE KEY');
  });

  it('clears a rejection so the same key id is tried again', () => {
    db.setMeta('rejected_key_id:Alex', 'key-aaa-111');
    db.setFillsCursorTsMs('Alex', 1_700_000_000_000);

    const result = add(db);
    expect(result.clearedRejection).toBe(true);
    expect(result.resumesHistory).toBe(true);
    expect(db.getMeta('rejected_key_id:Alex')).toBeUndefined();
  });

  it('replaces the key for the same Discord user and keeps the established name', () => {
    add(db);
    const result = add(db, { name: 'Someone Else', apiKeyId: 'key-bbb-222', privateKeyPem: `${PEM}\n` });
    expect(result.replaced).toBe(true);
    expect(result.name).toBe('Alex');
    expect(db.getRegisteredUsers()).toHaveLength(1);
    expect(db.getRegisteredUserByDiscordId(DISCORD_ID)!.api_key_id).toBe('key-bbb-222');
  });

  it('refuses a name another Discord user already has', () => {
    add(db);
    expect(() => add(db, { discordUserId: '223456789012345678' })).toThrow(/already registered/);
    expect(db.getRegisteredUsers()).toHaveLength(1);
  });

  it('asks again when the Discord id is short, and stops the key paste at the END line', async () => {
    const answers = [
      'Sam',
      '12',
      '123456789012345678',
      'key-ccc',
      '-----BEGIN PRIVATE KEY-----',
      'abc',
      '-----END PRIVATE KEY-----',
      'this line is not part of the key',
    ];
    const asked: string[] = [];
    const input = await promptRegisteredUser(async (question) => {
      asked.push(question);
      const next = answers.shift();
      if (next === undefined) throw new Error(`no answer left for: ${question}`);
      return next;
    });

    expect(input.name).toBe('Sam');
    expect(input.discordUserId).toBe('123456789012345678');
    expect(input.apiKeyId).toBe('key-ccc');
    expect(input.privateKeyPem).toBe('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
    expect(answers).toEqual(['this line is not part of the key']);
    expect(asked.some((question) => question.includes('17-20 digit'))).toBe(true);
  });

  it('accepts a one-line key that uses escaped newlines', () => {
    const pem = completePem('-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----');
    expect(pem).toBe('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
    expect(completePem('-----BEGIN PRIVATE KEY-----\nabc')).toBeUndefined();
  });

  it('reads a paste that has no Enter after the END line', async () => {
    const input = new PassThrough();
    const pending = readPastedPem(input, 20);
    input.write('\x1b[200~-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\x1b[201~');
    await expect(pending).resolves.toBe('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
  });

  it('rebuilds a key whose line breaks were stripped or turned into carriage returns', () => {
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    for (const damaged of [pem.replace(/\n/g, ''), pem.replace(/\n/g, '\r'), pem.replace(/\n/g, ' ')]) {
      const restored = completePem(damaged);
      expect(restored).toBeDefined();
      expect(createPrivateKey({ key: restored!, format: 'pem' }).asymmetricKeyType).toBe('rsa');
    }
  });

  it('refuses a Discord id or a PEM that cannot be stored', () => {
    expect(() => add(db, { discordUserId: 'nope' })).toThrow(/snowflake/);
    expect(() => add(db, { privateKeyPem: 'not a key' })).toThrow(/PRIVATE KEY/);
    expect(db.getRegisteredUsers()).toEqual([]);
  });
});
