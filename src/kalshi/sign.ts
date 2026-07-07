import { constants, createPrivateKey, createSign, type KeyObject } from 'node:crypto';

/**
 * Kalshi request signature: base64(RSA-PSS-SHA256(timestampMs + METHOD + path)),
 * salt length = digest length, path signed WITHOUT query string but WITH the
 * /trade-api/... prefix. Same scheme for REST and the WebSocket handshake.
 */

export function loadPrivateKey(pem: string): KeyObject {
  return createPrivateKey({ key: pem, format: 'pem' });
}

export function signKalshi(key: KeyObject, timestampMs: string, method: string, path: string): string {
  const pathWithoutQuery = path.split('?')[0]!;
  const message = `${timestampMs}${method.toUpperCase()}${pathWithoutQuery}`;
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
