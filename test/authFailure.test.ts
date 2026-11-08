import { describe, expect, it } from 'vitest';
import { isKalshiAuthFailure } from '../src/kalshi/authFailure.js';
import { KalshiApiError } from '../src/kalshi/client.js';

describe('isKalshiAuthFailure', () => {
  it('treats a 401 from Kalshi as a rejected key', () => {
    const err = new KalshiApiError(401, '{"error":{"details":"NOT_FOUND"}}', '/portfolio/fills');
    expect(isKalshiAuthFailure(err)).toBe(true);
  });

  it('does not treat a server error as a rejected key', () => {
    expect(isKalshiAuthFailure(new KalshiApiError(503, 'unavailable', '/portfolio/fills'))).toBe(false);
    expect(isKalshiAuthFailure(new Error('database is locked'))).toBe(false);
  });

  it('treats a websocket handshake 401 as a rejected key', () => {
    expect(isKalshiAuthFailure(new Error('Unexpected server response: 401'))).toBe(true);
  });
});
