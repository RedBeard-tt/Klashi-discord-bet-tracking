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
  maxRetries?: number;
}

/**
 * Serialized posting queue for one channel. Paces to ~5 msgs/5s and honors 429
 * retry_after from the response body. Never logs the token.
 */
export class DiscordPoster {
  private readonly url: string;
  private readonly authHeader: string;
  private readonly fetchImpl: typeof fetch;
  private readonly minGapMs: number;
  private readonly maxRetries: number;
  private queue: Promise<void> = Promise.resolve();
  private lastSentAt = 0;

  constructor(opts: DiscordPosterOptions) {
    const base = (opts.apiBase ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    this.url = `${base}/channels/${opts.channelId}/messages`;
    this.authHeader = `Bot ${opts.botToken}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.minGapMs = opts.minGapMs ?? 1100; // < 5/5s with headroom
    this.maxRetries = opts.maxRetries ?? 5;
  }

  /** Enqueue a message; resolves with the posted message id (or null on final failure). */
  post(message: DiscordMessage): Promise<string | null> {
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
    for (let attempt = 0; ; attempt++) {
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
        if (attempt >= this.maxRetries) {
          log.error('discord post failed permanently (network)', { error: String(err) });
          return null;
        }
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      this.lastSentAt = Date.now();

      if (res.ok) {
        const body = (await res.json()) as { id?: string };
        return body.id ?? null;
      }

      if (res.status === 429) {
        const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
        const waitMs = Math.ceil((body.retry_after ?? 1) * 1000);
        log.warn('discord rate limited', { waitMs, attempt });
        if (attempt >= this.maxRetries) return null;
        await sleep(waitMs);
        continue;
      }

      const text = await res.text().catch(() => '');
      if (res.status >= 500 && attempt < this.maxRetries) {
        log.warn('discord 5xx, retrying', { status: res.status, attempt });
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      // 401 bad token / 403 missing permission / 404 bad channel / 400 bad payload
      log.error('discord post rejected', { status: res.status, body: text.slice(0, 300) });
      return null;
    }
  }
}
