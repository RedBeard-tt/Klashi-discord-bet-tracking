import { describe, expect, it } from 'vitest';
import { KalshiApiError } from '../src/kalshi/client.js';
import { skippedUsersAlert, startAllUsers, withoutRegisteredNameClashes, type UserStartTarget } from '../src/startUsers.js';

function user(name: string, source: UserStartTarget['source'], apiKeyId: string): UserStartTarget {
  return { name, source, apiKeyId, privateKeyPem: 'pem' };
}

describe('startAllUsers', () => {
  it('keeps going after a rejection so every missing key is named', async () => {
    const started: string[] = [];
    const failures = await startAllUsers(
      [
        user('Alice', 'env', 'aaaaaaaa-1111-4000-8000-000000000001'),
        user('Bob', 'registered', 'bbbbbbbb-2222-4000-8000-000000000002'),
        user('Cara', 'env', 'cccccccc-3333-4000-8000-000000000003'),
      ],
      async (u) => {
        started.push(u.name);
        if (u.name === 'Alice' || u.name === 'Bob') {
          throw new KalshiApiError(
            401,
            '{"error":{"code":"authentication_error","details":"NOT_FOUND"}}',
            '/portfolio/fills',
          );
        }
      },
    );

    expect(started).toEqual(['Alice', 'Bob', 'Cara']);
    expect(failures.map((f) => f.name)).toEqual(['Alice', 'Bob']);
    expect(failures.every((f) => f.credential)).toBe(true);
    expect(failures[0]!.message).toContain('kalshi rejected Alice (env, key id starts with aaaaaaaa)');
    expect(failures[0]!.message).toContain('401');
    expect(failures[0]!.message).toContain('/portfolio/fills');
    expect(failures[0]!.message).toContain('NOT_FOUND');
    expect(failures[1]!.message).toContain('kalshi rejected Bob (registered, key id starts with bbbbbbbb)');
  });

  it('returns no failures when every user starts', async () => {
    const failures = await startAllUsers([user('Alice', 'env', 'aaaaaaaa-1111')], async () => undefined);
    expect(failures).toEqual([]);
  });

  it('marks a non-auth error as fatal so startup still aborts', async () => {
    const failures = await startAllUsers([user('Alice', 'env', 'aaaaaaaa-1111')], async () => {
      throw new Error('database is locked');
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.credential).toBe(false);
    expect(failures[0]!.message).toContain('database is locked');
  });

  it('carries the rejected key id so the caller can stop retrying it', async () => {
    const failures = await startAllUsers([user('Alice', 'env', 'aaaaaaaa-1111')], async () => {
      throw new KalshiApiError(401, 'nope', '/portfolio/fills');
    });
    expect(failures[0]!.apiKeyId).toBe('aaaaaaaa-1111');
  });

  it('names the paused accounts in the channel alert', () => {
    const alice = [{ name: 'Alice', source: 'env' as const }];
    expect(skippedUsersAlert(alice)).toContain('Alice');
    expect(skippedUsersAlert(alice)).toContain('that account is paused');
    expect(skippedUsersAlert([...alice, { name: 'Bob', source: 'env' }])).toContain('those accounts are paused');
  });

  it('does not start a Discord registration that reuses an env account name', () => {
    const targets = [
      user('Alice', 'env', 'key-a'),
      user('Alice', 'registered', 'key-b'),
      user('Bob', 'registered', 'key-c'),
    ];
    const { start, clashes } = withoutRegisteredNameClashes(targets);
    expect(start.map((t) => `${t.name}:${t.source}`)).toEqual(['Alice:env', 'Bob:registered']);
    expect(clashes.map((t) => t.apiKeyId)).toEqual(['key-b']);
  });

  it('tells each kind of account how to come back', () => {
    const env = skippedUsersAlert([{ name: 'Alice', source: 'env' }]);
    expect(env).toContain('Replace the USER_<n> key in Railway');
    expect(env).not.toContain('/register');

    const registered = skippedUsersAlert([{ name: 'Bob', source: 'registered' }]);
    expect(registered).toContain('stored key has been deleted');
    expect(registered).toContain('/register');
  });
});
