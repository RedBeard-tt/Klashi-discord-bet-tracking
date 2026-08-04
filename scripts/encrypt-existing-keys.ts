/**
 * One-time migration: encrypt any registered_users.private_key_pem rows still stored
 * as plaintext from before encryption-at-rest was added. Idempotent - rows already
 * encrypted under the current ENCRYPTION_KEY decrypt successfully and are left
 * untouched, so this is safe to run repeatedly (e.g. after every deploy).
 *
 * The app also runs this automatically on boot via BetTrackerDb.encryptLegacyPlaintextKeys.
 * Prefer that path on Railway (production images don't ship this script).
 *
 * Usage: npm run migrate:encrypt-keys
 */
import { loadConfig } from '../src/config.js';
import { BetTrackerDb } from '../src/db/index.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
const result = db.encryptLegacyPlaintextKeys();
console.log(
  `\nDone: ${result.migrated} migrated, ${result.alreadyEncrypted} already encrypted, ${result.skipped} skipped.`,
);
db.close();
