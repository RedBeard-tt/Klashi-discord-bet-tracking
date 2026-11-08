/**
 * Startup tries every account even after one Kalshi rejection, so a single boot
 * names each key production does not recognize. Railway's log view shows `msg`
 * and hides structured fields until a line is expanded, so the name and the
 * start of the key id go in the message text.
 */

export interface UserStartTarget {
  name: string;
  source: 'env' | 'registered';
  apiKeyId: string;
  privateKeyPem: string;
}

export interface UserStartFailure {
  name: string;
  message: string;
}

export function formatUserRejection(user: Pick<UserStartTarget, 'name' | 'source' | 'apiKeyId'>, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  const keyPrefix = user.apiKeyId.trim().slice(0, 8) || '(empty)';
  return `kalshi rejected ${user.name} (${user.source}, key id starts with ${keyPrefix}): ${detail}`;
}

/** Start every user. The first rejection must not hide a later one. */
export async function startAllUsers(
  users: UserStartTarget[],
  start: (user: UserStartTarget) => Promise<void>,
): Promise<UserStartFailure[]> {
  const failures: UserStartFailure[] = [];
  for (const user of users) {
    try {
      await start(user);
    } catch (err) {
      failures.push({ name: user.name, message: formatUserRejection(user, err) });
    }
  }
  return failures;
}
