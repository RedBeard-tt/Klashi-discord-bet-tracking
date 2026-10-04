import { constants, createPrivateKey, createSign, sign as cryptoSign, type KeyObject } from 'node:crypto';

/**
 * Kalshi request signature over `timestampMs + METHOD + path` (path without query,
 * with the /trade-api/... prefix). Same scheme for REST and the WebSocket handshake.
 *
 * - RSA keys: base64(RSA-PSS-SHA256(...)), salt length = digest length
 * - Ed25519 keys: base64(Ed25519(...)) over the raw UTF-8 message
 */

export function loadPrivateKey(pem: string): KeyObject {
  const key = createPrivateKey({ key: pem, format: 'pem' });
  const kind = key.asymmetricKeyType;
  if (kind !== 'rsa' && kind !== 'ed25519') {
    throw new Error(`unsupported Kalshi private key type "${kind ?? 'unknown'}"; expected RSA or Ed25519`);
  }
  return key;
}

export function signKalshi(key: KeyObject, timestampMs: string, method: string, path: string): string {
  const pathWithoutQuery = path.split('?')[0]!;
  const message = `${timestampMs}${method.toUpperCase()}${pathWithoutQuery}`;

  if (key.asymmetricKeyType === 'ed25519') {
    return cryptoSign(null, Buffer.from(message, 'utf8'), key).toString('base64');
  }

  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error(`unsupported Kalshi private key type "${key.asymmetricKeyType ?? 'unknown'}"; expected RSA or Ed25519`);
  }

  const signer = createSign('sha256');
  signer.update(message, 'utf8');
  return signer
    .sign({
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    })
    .toString('base64');
}

export interface KalshiAuthHeaders {
  'KALSHI-ACCESS-KEY': string;
  'KALSHI-ACCESS-SIGNATURE': string;
  'KALSHI-ACCESS-TIMESTAMP': string;
}

export function buildAuthHeaders(
  key: KeyObject,
  apiKeyId: string,
  method: string,
  path: string,
  nowMs: number = Date.now(),
): KalshiAuthHeaders {
  const ts = String(nowMs);
  return {
    'KALSHI-ACCESS-KEY': apiKeyId,
    'KALSHI-ACCESS-SIGNATURE': signKalshi(key, ts, method, path),
    'KALSHI-ACCESS-TIMESTAMP': ts,
  };
}
