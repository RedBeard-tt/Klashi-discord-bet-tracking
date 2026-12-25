import { log } from '../log.js';

const PAUSED_UNTIL_KEY = 'discord_paused_until_ms';

/** Where a pause is remembered across restarts. `BetTrackerDb` is one. */
export interface DiscordPauseStore {
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
}

export interface DiscordRestOptions {
  botToken: string;
  /** Required: a restart that forgets a ban posts into it, and that extends it. */
  store: DiscordPauseStore;
  apiBase?: string; // default https://discord.com/api/v10
  fetchImpl?: typeof fetch;
  /** A 429 whose wait reaches this is a ban, not a bucket limit. Default 15s. */
  banThresholdMs?: number;
  /** Pause after a second short 429 in a row. Default 15 min. */
  rateLimitCooldownMs?: number;
}

/**
 * `limited` means Discord refused the call, or it was never sent because a pause is on.
 * `strikes` counts short 429s in a row. It is 0 for a ban and for a call that was not sent.
 */
export type DiscordReply = { limited: false; res: Response } | { limited: true; strikes: number };

/**
 * The only way this app calls Discord's REST API. Every caller shares one instance, so a
 * 429 one of them gets stops all of them, and nothing is sent until the pause is over.
 * Calling early is what turned a short limit into bans of 10 hours. Never logs the token.
 *
 * The slash-command gateway is separate: discord.js calls Discord itself (see bot.ts).
 */
export class DiscordRest {
  private readonly base: string;
  private readonly token: string;
  private readonly store: DiscordPauseStore;
  private readonly fetchImpl: typeof fetch;
  private readonly banThresholdMs: number;
  private readonly rateLimitCooldownMs: number;
  private strikes = 0;
  private pausedUntil = 0;

  constructor(opts: DiscordRestOptions) {
    this.base = (opts.apiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    this.token = opts.botToken;
    this.store = opts.store;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.banThresholdMs = opts.banThresholdMs ?? 15_000;
    this.rateLimitCooldownMs = opts.rateLimitCooldownMs ?? 15 * 60_000;
    const stored = Number(this.store.getMeta(PAUSED_UNTIL_KEY) ?? 0);
    if (Number.isFinite(stored) && stored > Date.now()) {
      this.pausedUntil = stored;
      log.warn('discord still paused from earlier rate limit', { pauseMs: stored - Date.now() });
    }
  }

  /** How long until Discord may be called again. 0 when it may be called now. */
  pauseLeftMs(): number {
    return Math.max(0, this.pausedUntil - Date.now());
  }

  /** GET, or POST when there is a body. Throws only when Discord could not be reached. */
  async call(path: string, opts: { body?: unknown; signal?: AbortSignal } = {}): Promise<DiscordReply> {
    if (this.pauseLeftMs() > 0) return { limited: true, strikes: 0 };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method: opts.body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: opts.signal,
      });
    } catch (err) {
      // fetch quotes a malformed Authorization header in its error, token included.
      throw new Error(String(err).replaceAll(this.token, '[token]'));
    }
    if (res.status === 429) return this.onRateLimit(res);
    if (res.ok) {
      this.strikes = 0;
      if (this.pausedUntil !== 0) this.pauseUntil(0);
    }
    return { limited: false, res };
  }

  private async onRateLimit(res: Response): Promise<DiscordReply> {
    const { waitMs, global } = await parseDiscord429(res);
    if (waitMs >= this.banThresholdMs) {
      this.strikes = 0;
      this.pauseUntil(Date.now() + waitMs);
      log.warn('discord paused for rate limit', { pauseMs: waitMs, global });
      return { limited: true, strikes: 0 };
    }
    // One courtesy retry for a short bucket limit. A second 429 means the bucket is
    // still closed, so stop for the cooldown instead of probing.
    const strikes = ++this.strikes;
    const pauseMs = strikes >= 2 ? Math.max(waitMs, this.rateLimitCooldownMs) : waitMs;
    this.pauseUntil(Date.now() + pauseMs);
    log.warn('discord rate limited', { pauseMs, strikes, global });
    if (strikes >= 3) this.strikes = 0;
    return { limited: true, strikes };
  }

  /** untilMs is an epoch timestamp. 0 clears the pause. */
  private pauseUntil(untilMs: number): void {
    this.pausedUntil = untilMs;
    this.store.setMeta(PAUSED_UNTIL_KEY, String(untilMs));
  }
}

/** Prefer the longest signal Discord gives us, then pad so we don't immediately re-trip. */
export async function parseDiscord429(res: Response): Promise<{ waitMs: number; global: boolean }> {
  const body = (await res.json().catch(() => ({}))) as { retry_after?: number; global?: boolean };
  const headerRetry = Number(res.headers.get('retry-after'));
  const headerReset = Number(res.headers.get('x-ratelimit-reset-after'));
  const candidates = [body.retry_after, headerRetry, headerReset].filter(
    (n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0,
  );
  const seconds = candidates.length > 0 ? Math.max(...candidates) : 1;
  // Honor a real ban (production has seen ~10h). Only clamp garbage values so a
  // corrupt retry_after cannot park the queue for weeks. Probing earlier is what
  // extends the ban; slash commands use a separate client and are not blocked here.
  const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
  const waitMs = Math.min(MAX_WAIT_MS, Math.max(1000, Math.ceil(seconds * 1000) + 250));
  return { waitMs, global: Boolean(body.global) };
}
