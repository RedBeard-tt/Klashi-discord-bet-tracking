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
  apiKeyId: string;
  message: string;
  /** True when the key itself was rejected. Anything else should still fail startup. */
  credential: boolean;
}

/**
 * Channel notice when one or more accounts are paused so the rest can keep running.
 * It goes out once, on the boot that finds the key dead, so the fix named here is the
 * only way back: a later restart on the same key says nothing.
 */
export function skippedUsersAlert(skipped: Pick<UserStartFailure, 'name' | 'source'>[]): string {
  const who = skipped.map((s) => s.name).join(', ');
  const account = skipped.length === 1 ? 'that account is paused' : 'those accounts are paused';
  const fixes: string[] = [];
  if (skipped.some((s) => s.source === 'registered')) {
    fixes.push('The stored key has been deleted, so run /register with a new one to start tracking again.');
  }
  if (skipped.some((s) => s.source === 'env')) {
    fixes.push('Replace the USER_<n> key in Railway and restart.');
  }
  return (
    `${who}: Kalshi rejected the API key, or the stored key could not be read, so ${account}. ` +
    `The other accounts keep tracking. ${fixes.join(' ')}`
  );
}

export function formatUserRejection(user: Pick<UserStartTarget, 'name' | 'source' | 'apiKeyId'>, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  const keyPrefix = user.apiKeyId.trim().slice(0, 8) || '(empty)';
  return `kalshi rejected ${user.name} (${user.source}, key id starts with ${keyPrefix}): ${detail}`;
}

/**
 * A Discord registration must not take the name of an env account. Starting the
 * same name stops the pipeline that is already running, which would be the env key.
 */
export function withoutRegisteredNameClashes(targets: UserStartTarget[]): {
  start: UserStartTarget[];
  clashes: UserStartTarget[];
} {
  const envNames = new Set(targets.filter((t) => t.source === 'env').map((t) => t.name));
  const start: UserStartTarget[] = [];
  const clashes: UserStartTarget[] = [];
  for (const target of targets) {
    if (target.source === 'registered' && envNames.has(target.name)) clashes.push(target);
    else start.push(target);
  }
  return { start, clashes };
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
        apiKeyId: user.apiKeyId,
        message: formatUserRejection(user, err),
        credential: isKalshiAuthFailure(err),
      });
    }
  }
  return failures;
}
