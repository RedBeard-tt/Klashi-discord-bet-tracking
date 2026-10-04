import {
  constants,
  createPublicKey,
  generateKeyPairSync,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildAuthHeaders, loadPrivateKey, signKalshi } from '../src/kalshi/sign.js';

const { privateKey: rsaPrivate } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaPem = rsaPrivate.export({ type: 'pkcs8', format: 'pem' }) as string;
const rsaPublic = createPublicKey(rsaPrivate);

const { privateKey: edPrivate } = generateKeyPairSync('ed25519');
const edPem = edPrivate.export({ type: 'pkcs8', format: 'pem' }) as string;
const edPublic = createPublicKey(edPrivate);

function verifyRsa(message: string, signatureB64: string): boolean {
  return cryptoVerify(
    'sha256',
    Buffer.from(message, 'utf8'),
    {
      key: rsaPublic,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
    Buffer.from(signatureB64, 'base64'),
  );
}

function verifyEd25519(message: string, signatureB64: string, publicKey: KeyObject = edPublic): boolean {
  return cryptoVerify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(signatureB64, 'base64'));
}

describe('signKalshi', () => {
  it('produces a valid RSA-PSS signature over ts+METHOD+path', () => {
    const key = loadPrivateKey(rsaPem);
    const sig = signKalshi(key, '1703123456789', 'GET', '/trade-api/v2/portfolio/balance');
    expect(verifyRsa('1703123456789GET/trade-api/v2/portfolio/balance', sig)).toBe(true);
  });

  it('produces a valid Ed25519 signature over ts+METHOD+path', () => {
    const key = loadPrivateKey(edPem);
    const sig = signKalshi(key, '1703123456789', 'GET', '/trade-api/v2/portfolio/balance');
    expect(verifyEd25519('1703123456789GET/trade-api/v2/portfolio/balance', sig)).toBe(true);
  });

  it('strips query parameters before signing', () => {
    const key = loadPrivateKey(rsaPem);
    const sig = signKalshi(key, '1', 'GET', '/trade-api/v2/portfolio/orders?limit=5');
    expect(verifyRsa('1GET/trade-api/v2/portfolio/orders', sig)).toBe(true);
  });

  it('uppercases the method', () => {
    const key = loadPrivateKey(edPem);
    const sig = signKalshi(key, '2', 'get', '/trade-api/ws/v2');
    expect(verifyEd25519('2GET/trade-api/ws/v2', sig)).toBe(true);
  });

  it('rejects unsupported key types', () => {
    const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecPem = ecKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    expect(() => loadPrivateKey(ecPem)).toThrow(/unsupported Kalshi private key type/i);
  });

  it('buildAuthHeaders emits the three Kalshi headers with consistent timestamp', () => {
    const key = loadPrivateKey(rsaPem);
    const h = buildAuthHeaders(key, 'key-id', 'GET', '/trade-api/v2/portfolio/balance', 1703123456789);
    expect(h['KALSHI-ACCESS-KEY']).toBe('key-id');
    expect(h['KALSHI-ACCESS-TIMESTAMP']).toBe('1703123456789');
    expect(verifyRsa('1703123456789GET/trade-api/v2/portfolio/balance', h['KALSHI-ACCESS-SIGNATURE'])).toBe(true);
  });
});
