import { KalshiApiError } from './client.js';

/**
 * Kalshi rejected the credential itself: the key id is gone, or the websocket
 * handshake was refused with 401. A 5xx or a dropped socket is not this.
 */
export function isKalshiAuthFailure(err: unknown): boolean {
  if (err instanceof KalshiApiError) return err.status === 401;
  const message = err instanceof Error ? err.message : String(err);
  return /Unexpected server response: 401\b/.test(message);
}
