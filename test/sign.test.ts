import { constants, createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildAuthHeaders, loadPrivateKey, signKalshi } from '../src/kalshi/sign.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const publicKey = createPublicKey(privateKey);

function verify(message: string, signatureB64: string): boolean {
  return cryptoVerify(
    'sha256',
    Buffer.from(message, 'utf8'),
    {
      key: publicKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
    Buffer.from(signatureB64, 'base64'),
  );
}

describe('signKalshi', () => {
  it('produces a valid RSA-PSS signature over ts+METHOD+path', () => {
    const key = loadPrivateKey(pem);
    const sig = signKalshi(key, '1703123456789', 'GET', '/trade-api/v2/portfolio/balance');
    expect(verify('1703123456789GET/trade-api/v2/portfolio/balance', sig)).toBe(true);
  });

  it('strips query parameters before signing', () => {
    const key = loadPrivateKey(pem);
    const sig = signKalshi(key, '1', 'GET', '/trade-api/v2/portfolio/orders?limit=5');
    expect(verify('1GET/trade-api/v2/portfolio/orders', sig)).toBe(true);
  });

  it('uppercases the method', () => {
    const key = loadPrivateKey(pem);
    const sig = signKalshi(key, '2', 'get', '/trade-api/ws/v2');
    expect(verify('2GET/trade-api/ws/v2', sig)).toBe(true);
  });

  it('buildAuthHeaders emits the three Kalshi headers with consistent timestamp', () => {
    const key = loadPrivateKey(pem);
    const h = buildAuthHeaders(key, 'key-id', 'GET', '/trade-api/v2/portfolio/balance', 1703123456789);
    expect(h['KALSHI-ACCESS-KEY']).toBe('key-id');
    expect(h['KALSHI-ACCESS-TIMESTAMP']).toBe('1703123456789');
    expect(verify('1703123456789GET/trade-api/v2/portfolio/balance', h['KALSHI-ACCESS-SIGNATURE'])).toBe(true);
  });
});
