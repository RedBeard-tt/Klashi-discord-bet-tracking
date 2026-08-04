import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb, type RegisteredUser } from '../src/db/index.js';
import { encryptSecret } from '../src/crypto.js';

function user(overrides: Partial<RegisteredUser> = {}): RegisteredUser {
  return {
    discord_user_id: '111',
    name: 'Alice',
    api_key_id: 'key-a',
    private_key_pem: '-----BEGIN PRIVATE KEY-----\naaa\n-----END PRIVATE KEY-----',
    registered_at: 1_700_000_000_000,
    ...overrides,
  };
}

describe('registered_users repo (migration 003)', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('starts empty', () => {
    expect(db.getRegisteredUsers()).toEqual([]);
    expect(db.getRegisteredUserByDiscordId('111')).toBeUndefined();
  });

  it('inserts and reads back a registered user', () => {
    db.upsertRegisteredUser(user());
    expect(db.getRegisteredUsers()).toHaveLength(1);
    const got = db.getRegisteredUserByDiscordId('111')!;
    expect(got.name).toBe('Alice');
    expect(got.api_key_id).toBe('key-a');
    expect(got.private_key_pem).toContain('PRIVATE KEY');
  });

  it('replaces credentials on re-register (same discord id)', () => {
    db.upsertRegisteredUser(user());
    db.upsertRegisteredUser(user({ api_key_id: 'key-b', private_key_pem: 'new-pem PRIVATE KEY', registered_at: 2 }));
    expect(db.getRegisteredUsers()).toHaveLength(1); // no duplicate row
    const got = db.getRegisteredUserByDiscordId('111')!;
    expect(got.api_key_id).toBe('key-b');
    expect(got.private_key_pem).toBe('new-pem PRIVATE KEY');
  });

  it('deletes a registered user and reports whether a row was removed', () => {
    db.upsertRegisteredUser(user());
    expect(db.deleteRegisteredUser('111')).toBe(true);
    expect(db.getRegisteredUsers()).toEqual([]);
    expect(db.deleteRegisteredUser('111')).toBe(false); // already gone
  });

  it('enforces unique names across registered users', () => {
    db.upsertRegisteredUser(user({ discord_user_id: '111', name: 'Alice' }));
    expect(() => db.upsertRegisteredUser(user({ discord_user_id: '222', name: 'Alice' }))).toThrow();
  });
});

describe('registered_users encryption at rest', () => {
  it('never stores the plaintext PEM in SQLite', () => {
    const db = new BetTrackerDb(':memory:');
    db.upsertRegisteredUser(user());
    const raw = db.db.prepare('SELECT private_key_pem FROM registered_users WHERE discord_user_id = ?').get('111') as {
      private_key_pem: string;
    };
    expect(raw.private_key_pem).not.toContain('PRIVATE KEY');
    expect(raw.private_key_pem).not.toBe(user().private_key_pem);
    // but the public API still returns it transparently decrypted
    expect(db.getRegisteredUserByDiscordId('111')!.private_key_pem).toBe(user().private_key_pem);
  });

  it('uses distinct DB instances with different keys to prevent cross-reading', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const dbA = new BetTrackerDb(':memory:', keyA);
    dbA.upsertRegisteredUser(user());
    const rawRow = dbA.db.prepare('SELECT * FROM registered_users WHERE discord_user_id = ?').get('111') as RegisteredUser;

    // Simulate reading the same bytes back with the wrong key (e.g. ENCRYPTION_KEY
    // misconfigured after a restore) - decryptStoredPem's "is this a PEM?" fallback
    // must not accidentally succeed on ciphertext, since ciphertext never contains
    // "PRIVATE KEY" in plaintext.
    const dbB = new BetTrackerDb(':memory:', keyB);
    dbB.db
      .prepare(
        `INSERT INTO registered_users (discord_user_id, name, api_key_id, private_key_pem, registered_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(rawRow.discord_user_id, rawRow.name, rawRow.api_key_id, rawRow.private_key_pem, rawRow.registered_at);
    expect(() => dbB.getRegisteredUserByDiscordId('111')).toThrow(/neither valid ciphertext nor a recognizable PEM/);
  });

  it('gracefully reads legacy plaintext rows written before encryption-at-rest existed', () => {
    const key = randomBytes(32);
    const db = new BetTrackerDb(':memory:', key);
    const plainPem = '-----BEGIN PRIVATE KEY-----\nlegacy-unencrypted\n-----END PRIVATE KEY-----';
    // bypass upsertRegisteredUser (which would encrypt) to simulate a pre-migration row
    db.db
      .prepare(
        `INSERT INTO registered_users (discord_user_id, name, api_key_id, private_key_pem, registered_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('999', 'Legacy', 'key-legacy', plainPem, 1);

    const got = db.getRegisteredUserByDiscordId('999');
    expect(got!.private_key_pem).toBe(plainPem);
    expect(db.getRegisteredUsers().map((u) => u.private_key_pem)).toContain(plainPem);
  });

  it('encryptLegacyPlaintextKeys rewrites legacy plaintext and is idempotent', () => {
    const key = randomBytes(32);
    const db = new BetTrackerDb(':memory:', key);
    const plainPem = '-----BEGIN PRIVATE KEY-----\nlegacy-unencrypted\n-----END PRIVATE KEY-----';
    db.db
      .prepare(
        `INSERT INTO registered_users (discord_user_id, name, api_key_id, private_key_pem, registered_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('999', 'Legacy', 'key-legacy', plainPem, 1);

    expect(db.encryptLegacyPlaintextKeys()).toEqual({ migrated: 1, alreadyEncrypted: 0, skipped: 0 });
    const raw = db.db.prepare('SELECT private_key_pem FROM registered_users WHERE discord_user_id = ?').get('999') as {
      private_key_pem: string;
    };
    expect(raw.private_key_pem).not.toContain('PRIVATE KEY');
    expect(db.getRegisteredUserByDiscordId('999')!.private_key_pem).toBe(plainPem);
    expect(db.encryptLegacyPlaintextKeys()).toEqual({ migrated: 0, alreadyEncrypted: 1, skipped: 0 });
  });
});
