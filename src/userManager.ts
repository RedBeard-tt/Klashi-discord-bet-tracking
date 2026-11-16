import type { UserConfig } from './config.js';

/**
 * A per-user runtime pipeline the manager can start and stop. The concrete
 * implementation (client + fill listener + reconciler + backfill wiring) lives in
 * the orchestrator; this interface is all the manager needs, which keeps the
 * start/stop/replace logic testable with fake factories.
 */
export interface ManagedPipeline {
  readonly name: string;
  readonly isConnected: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Owns the set of live user pipelines keyed by user name, so accounts can be added
 * (env at boot, Discord `/register` at runtime) and removed (`/unregister`) without
 * restarting the process. Starting a name that already runs replaces it (used when a
 * user re-registers with a new key).
 */
export class UserManager<P extends ManagedPipeline> {
  private readonly pipelines = new Map<string, P>();

  constructor(private readonly factory: (user: UserConfig) => P) {}

  /** Start (or replace) the pipeline for a user. Returns the started pipeline. */
  async start(user: UserConfig): Promise<P> {
    await this.stop(user.name); // replace-if-present: re-register swaps credentials
    const pipeline = this.factory(user);
    this.pipelines.set(user.name, pipeline);
    try {
      await pipeline.start();
    } catch (err) {
      // A rejected key must not stay in the live set, or startup looks healthy while that account is dead.
      this.pipelines.delete(user.name);
      await pipeline.stop().catch(() => undefined);
      throw err;
    }
    return pipeline;
  }

  /** Stop and drop the pipeline for a name. Returns true if one was running. */
  async stop(name: string): Promise<boolean> {
    const pipeline = this.pipelines.get(name);
    if (!pipeline) return false;
    this.pipelines.delete(name);
    await pipeline.stop();
    return true;
  }

  async stopAll(): Promise<void> {
    const all = [...this.pipelines.values()];
    this.pipelines.clear();
    await Promise.all(all.map((p) => p.stop()));
  }

  has(name: string): boolean {
    return this.pipelines.has(name);
  }

  get(name: string): P | undefined {
    return this.pipelines.get(name);
  }

  list(): P[] {
    return [...this.pipelines.values()];
  }

  names(): string[] {
    return [...this.pipelines.keys()];
  }
}
