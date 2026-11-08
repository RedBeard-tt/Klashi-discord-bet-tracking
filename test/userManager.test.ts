import { describe, expect, it } from 'vitest';
import { UserManager, type ManagedPipeline } from '../src/userManager.js';
import type { UserConfig } from '../src/config.js';

/** Fake pipeline recording lifecycle calls; connectivity is settable per instance. */
class FakePipeline implements ManagedPipeline {
  started = 0;
  stopped = 0;
  isConnected = false;
  constructor(readonly name: string) {}
  async start(): Promise<void> {
    this.started++;
    this.isConnected = true;
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.isConnected = false;
  }
}

function cfg(name: string): UserConfig {
  return { name, apiKeyId: `key-${name}`, privateKeyPem: 'PRIVATE KEY' };
}

function managerWithLog(): { mgr: UserManager<FakePipeline>; created: FakePipeline[] } {
  const created: FakePipeline[] = [];
  const mgr = new UserManager<FakePipeline>((u) => {
    const p = new FakePipeline(u.name);
    created.push(p);
    return p;
  });
  return { mgr, created };
}

describe('UserManager', () => {
  it('starts a pipeline and tracks it by name', async () => {
    const { mgr } = managerWithLog();
    const p = await mgr.start(cfg('Alice'));
    expect(p.started).toBe(1);
    expect(mgr.has('Alice')).toBe(true);
    expect(mgr.names()).toEqual(['Alice']);
    expect(mgr.get('Alice')).toBe(p);
  });

  it('stops a pipeline and forgets it', async () => {
    const { mgr } = managerWithLog();
    const p = await mgr.start(cfg('Alice'));
    expect(await mgr.stop('Alice')).toBe(true);
    expect(p.stopped).toBe(1);
    expect(mgr.has('Alice')).toBe(false);
    expect(await mgr.stop('Alice')).toBe(false); // nothing to stop the second time
  });

  it('replaces an existing pipeline when starting the same name again', async () => {
    const { mgr, created } = managerWithLog();
    const first = await mgr.start(cfg('Alice'));
    const second = await mgr.start(cfg('Alice')); // e.g. re-register with a new key
    expect(created).toHaveLength(2);
    expect(first.stopped).toBe(1); // old one torn down
    expect(second.started).toBe(1);
    expect(mgr.get('Alice')).toBe(second);
    expect(mgr.names()).toEqual(['Alice']); // still just one
  });

  it('forgets a pipeline whose start throws, so a rejected key is not left running', async () => {
    const created: FakePipeline[] = [];
    const mgr = new UserManager<FakePipeline>((u) => {
      const p = new FakePipeline(u.name);
      p.start = async () => {
        throw new Error('Kalshi API 401');
      };
      created.push(p);
      return p;
    });
    await expect(mgr.start(cfg('Alice'))).rejects.toThrow(/401/);
    expect(mgr.has('Alice')).toBe(false);
    expect(mgr.names()).toEqual([]);
    expect(created[0]!.stopped).toBe(1);
  });

  it('stopAll tears down every pipeline', async () => {
    const { mgr, created } = managerWithLog();
    await mgr.start(cfg('Alice'));
    await mgr.start(cfg('Bob'));
    await mgr.stopAll();
    expect(created.every((p) => p.stopped === 1)).toBe(true);
    expect(mgr.list()).toEqual([]);
  });

  it('list reflects live connectivity', async () => {
    const { mgr } = managerWithLog();
    const a = await mgr.start(cfg('Alice'));
    await mgr.start(cfg('Bob'));
    a.isConnected = false;
    const status = mgr.list().map((p) => ({ name: p.name, connected: p.isConnected }));
    expect(status).toEqual([
      { name: 'Alice', connected: false },
      { name: 'Bob', connected: true },
    ]);
  });
});
