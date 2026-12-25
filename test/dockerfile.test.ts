import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** `docker build` accepts both of these. Only the Railway deploy fails. */
describe('Dockerfile on Railway', () => {
  const instructions = readFileSync('Dockerfile', 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0]!.toUpperCase());

  it('has no VOLUME: Railway refuses the build, and mounts /app/data itself', () => {
    expect(instructions).not.toContain('VOLUME');
  });

  it('has no USER: the mount belongs to root, so anyone else gets SQLITE_CANTOPEN', () => {
    expect(instructions).not.toContain('USER');
  });
});
