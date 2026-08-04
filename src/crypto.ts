import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encryption at rest for secrets stored in SQLite (currently: registered_users.private_key_pem).
 * AES-256-GCM: authenticated encryption, so a tampered/corrupted ciphertext fails to
 * decrypt instead of silently returning garbage. One key for the whole app, supplied
 * via the ENCRYPTION_KEY env var (base64, 32 bytes) - kept out of the SQLite volume
 * entirely, so copying the DB file alone does not expose anyone's Kalshi key.
 */

const ALGO = 'aes-256-gcm';
const KEY_LEN = 32; // AES-256
const IV_LEN = 12; // recommended GCM nonce size
const TAG_LEN = 16;

/** Decode and validate an ENCRYPTION_KEY value. Throws with a fix-it message on any mismatch. */
export function parseEncryptionKey(base64Key: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(base64Key, 'base64');
  } catch {
    throw new Error('ENCRYPTION_KEY is not valid base64. Generate one with: openssl rand -base64 32');
  }
  if (key.length !== KEY_LEN) {
    throw new Error(
      `ENCRYPTION_KEY must decode to exactly ${KEY_LEN} bytes (got ${key.length}). ` +
        'Generate one with: openssl rand -base64 32',
    );
  }
  return key;
}

/** Encrypt a UTF-8 string. Output: base64(iv[12] || authTag[16] || ciphertext). */
export function encryptSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

/** Inverse of {@link encryptSecret}. Throws if the key is wrong or the blob was tampered with. */
export function decryptSecret(blob: string, key: Buffer): string {
  const buf = Buffer.from(blob, 'base64');
  if (buf.length < IV_LEN + TAG_LEN) {
    throw new Error('encrypted value is too short to be valid');
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}
