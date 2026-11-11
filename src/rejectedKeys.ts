/**
 * A Kalshi key the exchange refuses is dead until someone replaces it, so the tracker
 * says so once and then stops carrying it. The key id behind the notice is remembered,
 * a registered user's stored PEM is deleted outright, and later boots skip the account
 * in silence. A different key id for the same name is tried again, so replacing the
 * credential is all it takes to come back.
 */
import { log } from './log.js';
import type { UserStartFailure, UserStartTarget } from './startUsers.js';

/** The part of the database this bookkeeping touches. */
export interface RejectedKeyStore {
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): boolean;
  deleteRegisteredUserByName(name: string): boolean;
}

function metaKey(userName: string): string {
  return `rejected_key_id:${userName}`;
}

/**
 * Split startup targets into the ones worth trying and the ones still holding the key
 * that was already announced as dead.
 */
export function partitionRejectedTargets(
  targets: UserStartTarget[],
  store: RejectedKeyStore,
): { start: UserStartTarget[]; skipped: UserStartTarget[] } {
  const start: UserStartTarget[] = [];
  const skipped: UserStartTarget[] = [];
  for (const target of targets) {
    if (store.getMeta(metaKey(target.name)) === target.apiKeyId) skipped.push(target);
    else start.push(target);
  }
  return { start, skipped };
}

/** Record the rejection and stop storing the key. Safe to call twice for one account. */
export function retireRejectedKey(failure: UserStartFailure, store: RejectedKeyStore): void {
  store.setMeta(metaKey(failure.name), failure.apiKeyId);
  if (failure.source !== 'registered') return;
  if (store.deleteRegisteredUserByName(failure.name)) {
    log.warn(`${failure.name}: deleted the stored Kalshi key, it is no longer valid`, { user: failure.name });
  }
}

/** Forget the rejection so a working key can be announced as dead if it ever is. */
export function clearRejectedKey(userName: string, store: RejectedKeyStore): void {
  store.deleteMeta(metaKey(userName));
}

/**
 * A key that dies after startup. Returns false when this name was already paused,
 * so the channel notice goes out once.
 */
export function noteRuntimeRejection(
  name: string,
  source: UserStartFailure['source'],
  apiKeyId: string,
  paused: Map<string, UserStartFailure['source']>,
  store: RejectedKeyStore,
): boolean {
  if (paused.has(name)) return false;
  paused.set(name, source);
  retireRejectedKey({ name, source, apiKeyId, message: '', credential: true }, store);
  return true;
}
