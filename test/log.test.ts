import { afterEach, describe, expect, it, vi } from 'vitest';
import { log, userLog } from '../src/log.js';

function logged(write: () => void): Record<string, unknown> {
  const out = vi.spyOn(console, 'error').mockImplementation(() => {});
  write();
  return JSON.parse(String(out.mock.calls[0]![0])) as Record<string, unknown>;
}
afterEach(() => {
  vi.restoreAllMocks();
});

describe('log message text, the only part the Railway phone view shows', () => {
  it('names the account and the reason, and keeps them as fields', () => {
    expect(logged(() => log.error('backfill failed', { user: 'Alice', error: 'Error: Kalshi API 401' }))).toMatchObject({
      msg: 'Alice: backfill failed: Error: Kalshi API 401',
      user: 'Alice',
      error: 'Error: Kalshi API 401',
    });
  });

  it('leaves a message with neither alone', () => {
    expect(logged(() => log.error('startup failed', { sha: 'abc' })).msg).toBe('startup failed');
  });

  it('userLog names the account on every line', () => {
    expect(logged(() => userLog('Bob').error('ws error', { error: 'timed out' })).msg).toBe('Bob: ws error: timed out');
  });

  it('cannot take a field called msg, which used to replace the message', () => {
    // @ts-expect-error msg is the message text
    log.debug('ws fill normalization failed', { msg: {} });
  });
});
