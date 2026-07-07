import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb, type RegisteredUser } from '../src/db/index.js';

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
