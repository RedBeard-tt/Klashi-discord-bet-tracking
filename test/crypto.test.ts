import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, parseEncryptionKey } from '../src/crypto.js';

describe('parseEncryptionKey', () => {
  it('decodes a valid base64 32-byte key', () => {
    const raw = randomBytes(32);
    const key = parseEncryptionKey(raw.toString('base64'));
    expect(key.equals(raw)).toBe(true);
  });

  it('rejects a key shorter than 32 bytes', () => {
    expect(() => parseEncryptionKey(Buffer.from('short').toString('base64'))).toThrow(/32 bytes/);
  });

  it('rejects a key longer than 32 bytes', () => {
    expect(() => parseEncryptionKey(randomBytes(48).toString('base64'))).toThrow(/32 bytes/);
  });

  it('rejects an empty string', () => {
    expect(() => parseEncryptionKey('')).toThrow(/32 bytes/);
  });
});

describe('encryptSecret / decryptSecret', () => {
  const key = randomBytes(32);

  it('round-trips arbitrary text, including PEM-shaped content', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIExampleFakeKeyDataHere==\n-----END PRIVATE KEY-----';
    const ciphertext = encryptSecret(pem, key);
    expect(ciphertext).not.toContain('PRIVATE KEY');
    expect(decryptSecret(ciphertext, key)).toBe(pem);
  });

  it('round-trips unicode content', () => {
    const text = 'héllo 🔑 wörld';
    expect(decryptSecret(encryptSecret(text, key), key)).toBe(text);
  });

  it('produces different ciphertext for the same plaintext on repeated calls (random IV)', () => {
    const a = encryptSecret('same value', key);
    const b = encryptSecret('same value', key);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, key)).toBe('same value');
    expect(decryptSecret(b, key)).toBe('same value');
  });

  it('fails to decrypt with the wrong key', () => {
    const ciphertext = encryptSecret('secret', key);
    const wrongKey = randomBytes(32);
    expect(() => decryptSecret(ciphertext, wrongKey)).toThrow();
  });

  it('fails to decrypt a tampered ciphertext (auth tag check)', () => {
    const ciphertext = encryptSecret('secret', key);
    const buf = Buffer.from(ciphertext, 'base64');
    buf[buf.length - 1] = (buf[buf.length - 1]! ^ 0xff) & 0xff; // flip last byte
    expect(() => decryptSecret(buf.toString('base64'), key)).toThrow();
  });

  it('rejects a too-short blob', () => {
    expect(() => decryptSecret(Buffer.from('x').toString('base64'), key)).toThrow(/too short/);
  });
});
