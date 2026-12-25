import { DiscordRest, type DiscordPauseStore, type DiscordRestOptions } from '../src/discord/rest.js';

/** A store that remembers a pause the way the database does. */
export function pauseStore(pausedUntilMs = 0): DiscordPauseStore & { saved: number[] } {
  let value = String(pausedUntilMs);
  const saved: number[] = [];
  return {
    saved,
    getMeta: () => value,
    setMeta: (_key, next) => {
      value = next;
      saved.push(Number(next));
    },
  };
}

export function fakeRest(fetchImpl: typeof fetch, opts: Partial<DiscordRestOptions> = {}): DiscordRest {
  return new DiscordRest({ botToken: 'secret-token', store: pauseStore(), fetchImpl, ...opts });
}
