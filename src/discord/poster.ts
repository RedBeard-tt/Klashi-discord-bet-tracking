import { setTimeout as sleep } from 'node:timers/promises';
import { log } from '../log.js';
import type { DiscordMessage } from './embeds.js';

export interface DiscordPosterOptions {
  botToken: string;
  channelId: string;
  apiBase?: string; // default https://discord.com/api/v10
  fetchImpl?: typeof fetch;
  /** Client-side pacing: Discord allows 5 msgs / 5 s per channel. */
  minGapMs?: number;
  /** Soft failures (network / 5xx) before giving up on one message. */
  maxRetries?: number;
  /**
   * After a second short 429, stop calling Discord for this long (default 15 min).
   * A third short 429 drops the current message and leaves the pause in place.
   */
  rateLimitCooldownMs?: number;
  /**
   * A 429 whose wait exceeds this is a ban, not a bucket limit. Park until
   * Discord's retry_after instead of probing again. Default 15s.
   */
  banThresholdMs?: number;
  /** When false, post() is a no-op (no Discord HTTP). Default true. */
  postingEnabled?: boolean;
  /** Epoch ms. A restart reads this so it does not post into an active ban. */
  getPausedUntil?: () => number;
  setPausedUntil?: (untilMs: number) => void;
  /** Test hook. Production waits with timers/promises. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Serialized posting queue for one channel. Paces under Discord's 5 msgs/5s channel
 * limit and honors 429 retry_after (body + headers). Never logs the token.
 */
export class DiscordPoster {
  private readonly url: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly minGapMs: number;
  private readonly maxRetries: number;
  private readonly rateLimitCooldownMs: number;
  private readonly banThresholdMs: number;
  private readonly postingEnabled: boolean;
  private readonly getPausedUntil?: () => number;
  private readonly setPausedUntil?: (untilMs: number) => void;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  private lastSentAt = 0;
  private loggedDisabled = false;
  /** Shared across the queue so one limited message parks every later post. */
  private consecutive429 = 0;
  private pausedUntil = 0;

  constructor(opts: DiscordPosterOptions) {
    const base = (opts.apiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    this.url = `${base}/channels/${opts.channelId}/messages`;
    this.authHeader = `Bot ${opts.botToken}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.minGapMs = opts.minGapMs ?? 1200; // < 5/5s with headroom
    this.maxRetries = opts.maxRetries ?? 5;
    this.rateLimitCooldownMs = opts.rateLimitCooldownMs ?? 15 * 60_000;
    this.banThresholdMs = opts.banThresholdMs ?? 15_000;
    this.postingEnabled = opts.postingEnabled ?? true;
    this.getPausedUntil = opts.getPausedUntil;
    this.setPausedUntil = opts.setPausedUntil;
    this.sleepImpl = opts.sleepImpl ?? sleep;
    const stored = this.getPausedUntil?.() ?? 0;
    if (Number.isFinite(stored) && stored > Date.now()) {
      this.pausedUntil = stored;
      log.warn('discord posting still paused from earlier rate limit', {
        pauseMs: stored - Date.now(),
      });
    }
  }

  /** Enqueue a message; resolves with the posted message id (or null on final failure). */
  post(message: DiscordMessage): Promise<string | null> {
    if (!this.postingEnabled) {
      if (!this.loggedDisabled) {
        this.loggedDisabled = true;
        log.warn('discord posting disabled (DISCORD_POSTING_ENABLED=false); channel messages are skipped');
      }
      return Promise.resolve(null);
    }
    const result = this.queue.then(() => this.send(message));
    // keep the chain alive even if a send ultimately fails
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Wait until everything queued so far has been attempted. */
  flush(): Promise<void> {
    return this.queue;
  }

  /**
   * Delete one channel message. A failure is logged and swallowed: the slip row
   * is already gone, and a Discord error must not take the process down.
   * Stays off the post queue so a posting pause cannot block an undo.
   */
  async deleteMessage(messageId: string): Promise<void> {
    if (!this.postingEnabled || !messageId) return;
    try {
      const res = await this.fetchImpl(`${this.url}/${encodeURIComponent(messageId)}`, {
        method: 'DELETE',
        headers: { Authorization: this.authHeader },
      });
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '');
        log.warn('could not delete slip message', { status: res.status, body: text.slice(0, 200) });
      }
    } catch (err) {
      log.warn(`could not delete slip message: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async send(message: DiscordMessage): Promise<string | null> {
    let softFailures = 0;

    for (;;) {
      const pauseLeft = this.pausedUntil - Date.now();
      if (pauseLeft > 0) await this.sleepImpl(pauseLeft);

      const gap = this.minGapMs - (Date.now() - this.lastSentAt);
      if (gap > 0) await this.sleepImpl(gap);

      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: { Authorization: this.authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify(message),
        });
      } catch (err) {
        softFailures++;
        if (softFailures > this.maxRetries) {
          log.error('discord post failed permanently (network)', { error: String(err) });
          return null;
        }
        await this.sleepImpl(1000 * 2 ** (softFailures - 1));
        continue;
      }

      if (res.ok) {
        this.lastSentAt = Date.now();
        this.consecutive429 = 0;
        if (this.pausedUntil !== 0) this.armPause(0);
        const body = (await res.json()) as { id?: string };
        return body.id ?? null;
      }

      if (res.status === 429) {
        const { waitMs, global } = await parseDiscord429(res);
        // A long retry_after is a ban. Probing again (the old 60s cap) is what
        // stretched a short limit into a multi-hour Cloudflare block.
        if (waitMs >= this.banThresholdMs) {
          this.consecutive429 = 0;
          this.armPause(Date.now() + waitMs);
          log.warn('discord posting paused for rate limit', { pauseMs: waitMs, global });
          continue;
        }
        this.consecutive429++;
        // One courtesy retry for a short bucket limit. A second 429 means the
        // bucket is still closed — park the whole queue instead of probing.
        if (this.consecutive429 >= 2) {
          const pauseMs = Math.max(waitMs, this.rateLimitCooldownMs);
          this.armPause(Date.now() + pauseMs);
          log.warn('discord posting paused after repeated rate limit', {
            pauseMs,
            attempt: this.consecutive429,
            global,
          });
          if (this.consecutive429 >= 3) {
            this.consecutive429 = 0;
            return null;
          }
          continue;
        }
        log.warn('discord rate limited', { waitMs, attempt: this.consecutive429, global });
        await this.sleepImpl(waitMs);
        continue;
      }

      // Non-429 responses still consumed a request slot from Discord's POV.
      this.lastSentAt = Date.now();
      const text = await res.text().catch(() => '');
      if (res.status >= 500) {
        softFailures++;
        if (softFailures <= this.maxRetries) {
          log.warn('discord 5xx, retrying', { status: res.status, attempt: softFailures });
          await this.sleepImpl(1000 * 2 ** (softFailures - 1));
          continue;
        }
      }
      // 401 bad token / 403 missing permission / 404 bad channel / 400 bad payload
      log.error('discord post rejected', { status: res.status, body: text.slice(0, 300) });
      return null;
    }
  }

  /** untilMs is an epoch timestamp. 0 clears a pause after a successful post. */
  private armPause(untilMs: number): void {
    this.pausedUntil = untilMs;
    this.setPausedUntil?.(untilMs);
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
