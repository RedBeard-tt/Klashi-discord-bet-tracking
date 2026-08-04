/**
 * One-time migration: encrypt any registered_users.private_key_pem rows still stored
 * as plaintext from before encryption-at-rest was added. Idempotent - rows already
 * encrypted under the current ENCRYPTION_KEY decrypt successfully and are left
 * untouched, so this is safe to run repeatedly (e.g. after every deploy).
 *
 * The app itself tolerates un-migrated plaintext rows (falls back gracefully on
 * read), but they stay plaintext on disk until this is run.
 *
 * Usage: npm run migrate:encrypt-keys
 */
import { loadConfig } from '../src/config.js';
import { BetTrackerDb } from '../src/db/index.js';
import { decryptSecret, encryptSecret } from '../src/crypto.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);

const rows = db.db.prepare('SELECT discord_user_id, name, private_key_pem FROM registered_users').all() as {
  discord_user_id: string;
  name: string;
  private_key_pem: string;
}[];

let migrated = 0;
let alreadyEncrypted = 0;
let skipped = 0;

for (const row of rows) {
  try {
    decryptSecret(row.private_key_pem, cfg.encryptionKey);
    alreadyEncrypted++;
    continue; // already ciphertext under the current key - nothing to do
  } catch {
    // fall through: not valid ciphertext under this key, try treating as legacy plaintext
  }

  if (!row.private_key_pem.includes('PRIVATE KEY')) {
    console.error(`skipping ${row.name} (${row.discord_user_id}): value is neither valid ciphertext nor a PEM`);
    skipped++;
    continue;
  }

  const encrypted = encryptSecret(row.private_key_pem, cfg.encryptionKey);
  db.db.prepare('UPDATE registered_users SET private_key_pem = ? WHERE discord_user_id = ?').run(encrypted, row.discord_user_id);
  console.log(`encrypted key for ${row.name}`);
  migrated++;
}

console.log(`\nDone: ${migrated} migrated, ${alreadyEncrypted} already encrypted, ${skipped} skipped, ${rows.length} total.`);
db.close();
