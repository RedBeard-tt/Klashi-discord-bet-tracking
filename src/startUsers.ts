/**
 * Startup tries every account even after one Kalshi rejection, so a single boot
 * names each key production does not recognize. Railway's log view shows `msg`
 * and hides structured fields until a line is expanded, so the name and the
 * start of the key id go in the message text.
 *
 * A credential rejection is recorded and skipped. Any other error is marked
 * `credential: false` so the caller can still abort startup and let the
 * platform retry a real outage.
 */
import { isKalshiAuthFailure } from './kalshi/authFailure.js';

export interface UserStartTarget {
  name: string;
  source: 'env' | 'registered';
  apiKeyId: string;
  privateKeyPem: string;
}

export interface UserStartFailure {
  name: string;
  source: UserStartTarget['source'];
  message: string;
  /** True when the key itself was rejected. Anything else should still fail startup. */
  credential: boolean;
}

/** Channel notice when one or more accounts are paused so the rest can keep running. */
export function skippedUsersAlert(names: string[]): string {
  const who = names.join(', ');
  const account = names.length === 1 ? 'that account is paused' : 'those accounts are paused';
  return (
    `${who}: Kalshi rejected the API key, or the stored key could not be read, so ${account}. ` +
    'The other accounts keep tracking. Run /register with a new key, or replace the USER_<n> key in Railway and restart.'
  );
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
      failures.push({
        name: user.name,
        source: user.source,
        message: formatUserRejection(user, err),
        credential: isKalshiAuthFailure(err),
      });
    }
  }
  return failures;
}
