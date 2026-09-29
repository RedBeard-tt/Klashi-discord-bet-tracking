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
   * Consecutive 429s before giving up on one message. Discord sometimes returns a
   * short retry_after while the bucket still needs longer to refill; keep trying.
   */
  maxRateLimitRetries?: number;
  /** When false, post() is a no-op (no Discord HTTP). Default true. */
  postingEnabled?: boolean;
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
  private readonly maxRateLimitRetries: number;
  private readonly postingEnabled: boolean;
  private queue: Promise<void> = Promise.resolve();
  private lastSentAt = 0;
  private loggedDisabled = false;

  constructor(opts: DiscordPosterOptions) {
    const base = (opts.apiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    this.url = `${base}/channels/${opts.channelId}/messages`;
    this.authHeader = `Bot ${opts.botToken}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.minGapMs = opts.minGapMs ?? 1200; // < 5/5s with headroom
    this.maxRetries = opts.maxRetries ?? 5;
    this.maxRateLimitRetries = opts.maxRateLimitRetries ?? 30;
    this.postingEnabled = opts.postingEnabled ?? true;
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

  private async send(message: DiscordMessage): Promise<string | null> {
    let softFailures = 0;
    let rateLimitHits = 0;

    for (;;) {
      const gap = this.minGapMs - (Date.now() - this.lastSentAt);
      if (gap > 0) await sleep(gap);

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
        await sleep(1000 * 2 ** (softFailures - 1));
        continue;
      }

      if (res.ok) {
        this.lastSentAt = Date.now();
        const body = (await res.json()) as { id?: string };
        return body.id ?? null;
      }

      if (res.status === 429) {
        rateLimitHits++;
        const { waitMs, global } = await parseDiscord429(res);
        // Discord sometimes under-reports retry_after; escalate if we keep bouncing.
        const escalated = Math.max(waitMs, Math.min(30_000, 1000 * 2 ** Math.min(rateLimitHits - 1, 4)));
        log.warn('discord rate limited', { waitMs: escalated, attempt: rateLimitHits, global });
        if (rateLimitHits > this.maxRateLimitRetries) {
          log.error('discord rate limited permanently; dropping message', {
            attempts: rateLimitHits,
            waitMs: escalated,
            global,
          });
          return null;
        }
        await sleep(escalated);
        continue;
      }

      // Non-429 responses still consumed a request slot from Discord's POV.
      this.lastSentAt = Date.now();
      const text = await res.text().catch(() => '');
      if (res.status >= 500) {
        softFailures++;
        if (softFailures <= this.maxRetries) {
          log.warn('discord 5xx, retrying', { status: res.status, attempt: softFailures });
          await sleep(1000 * 2 ** (softFailures - 1));
          continue;
        }
      }
      // 401 bad token / 403 missing permission / 404 bad channel / 400 bad payload
      log.error('discord post rejected', { status: res.status, body: text.slice(0, 300) });
      return null;
    }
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
  // Cap so a Cloudflare-style multi-hour retry_after cannot freeze the post queue
  // (and starve slash-command replies that share the bot token).
  const MAX_WAIT_MS = 60_000;
  const waitMs = Math.min(MAX_WAIT_MS, Math.max(1000, Math.ceil(seconds * 1000) + 250));
  return { waitMs, global: Boolean(body.global) };
}
