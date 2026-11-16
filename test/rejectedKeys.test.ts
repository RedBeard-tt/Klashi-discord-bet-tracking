import { beforeEach, describe, expect, it } from 'vitest';
import { BetTrackerDb } from '../src/db/index.js';
import { clearRejectedKey, noteRuntimeRejection, partitionRejectedTargets, retireRejectedKey } from '../src/rejectedKeys.js';
import type { UserStartFailure, UserStartTarget } from '../src/startUsers.js';

function target(name: string, source: UserStartTarget['source'], apiKeyId: string): UserStartTarget {
  return { name, source, apiKeyId, privateKeyPem: '-----BEGIN PRIVATE KEY-----\naaa\n-----END PRIVATE KEY-----' };
}

function failure(name: string, source: UserStartTarget['source'], apiKeyId: string): UserStartFailure {
  return { name, source, apiKeyId, message: `kalshi rejected ${name}`, credential: true };
}

describe('rejected keys', () => {
  let db: BetTrackerDb;
  beforeEach(() => {
    db = new BetTrackerDb(':memory:');
  });

  it('deletes a registered user\u2019s stored key once it is rejected', () => {
    db.upsertRegisteredUser({
      discord_user_id: '111',
      name: 'Bob',
      api_key_id: 'key-b',
      private_key_pem: '-----BEGIN PRIVATE KEY-----\nbbb\n-----END PRIVATE KEY-----',
      registered_at: 1,
    });

    retireRejectedKey(failure('Bob', 'registered', 'key-b'), db);

    expect(db.getRegisteredUsers()).toEqual([]);
    expect(db.getRegisteredUserByDiscordId('111')).toBeUndefined();
  });

  it('skips an env account still holding the key that was already announced', () => {
    const targets = [target('Alice', 'env', 'key-a'), target('Cara', 'env', 'key-c')];
    retireRejectedKey(failure('Alice', 'env', 'key-a'), db);

    const { start, skipped } = partitionRejectedTargets(targets, db);
    expect(start.map((t) => t.name)).toEqual(['Cara']);
    expect(skipped.map((t) => t.name)).toEqual(['Alice']);
  });

  it('retries the account once the key id changes', () => {
    retireRejectedKey(failure('Alice', 'env', 'key-a'), db);
    const { start, skipped } = partitionRejectedTargets([target('Alice', 'env', 'key-new')], db);
    expect(start.map((t) => t.name)).toEqual(['Alice']);
    expect(skipped).toEqual([]);
  });

  it('forgets the rejection so a working key can be announced again later', () => {
    retireRejectedKey(failure('Alice', 'env', 'key-a'), db);
    clearRejectedKey('Alice', db);
    expect(partitionRejectedTargets([target('Alice', 'env', 'key-a')], db).start).toHaveLength(1);
  });

  it('pauses a live account once when the key is rejected after startup', () => {
    db.upsertRegisteredUser({
      discord_user_id: '111',
      name: 'Bob',
      api_key_id: 'key-b',
      private_key_pem: '-----BEGIN PRIVATE KEY-----\nbbb\n-----END PRIVATE KEY-----',
      registered_at: 1,
    });
    const paused = new Map<string, 'env' | 'registered'>();
    expect(noteRuntimeRejection('Bob', 'registered', 'key-b', paused, db)).toBe(true);
    expect(noteRuntimeRejection('Bob', 'registered', 'key-b', paused, db)).toBe(false);
    expect(db.getRegisteredUsers()).toEqual([]);
    expect(paused.get('Bob')).toBe('registered');
  });

  it('is a no-op the second time an account is retired', () => {
    retireRejectedKey(failure('Bob', 'registered', 'key-b'), db);
    expect(() => retireRejectedKey(failure('Bob', 'registered', 'key-b'), db)).not.toThrow();
    expect(partitionRejectedTargets([target('Bob', 'registered', 'key-b')], db).skipped).toHaveLength(1);
  });
});
