import { describe, expect, it } from 'vitest';
import { KalshiApiError } from '../src/kalshi/client.js';
import { skippedUsersAlert, startAllUsers, type UserStartTarget } from '../src/startUsers.js';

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

  it('names the paused accounts in the channel alert', () => {
    expect(skippedUsersAlert(['Alice'])).toContain('Alice');
    expect(skippedUsersAlert(['Alice'])).toContain('that account is paused');
    expect(skippedUsersAlert(['Alice', 'Bob'])).toContain('those accounts are paused');
  });
});
