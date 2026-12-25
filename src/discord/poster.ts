import { setTimeout as sleep } from 'node:timers/promises';
import { log } from '../log.js';
import type { DiscordMessage } from './embeds.js';
import type { DiscordReply, DiscordRest } from './rest.js';

export interface DiscordPosterOptions {
  rest: DiscordRest;
  channelId: string;
  /** Client-side pacing: Discord allows 5 msgs / 5 s per channel. */
  minGapMs?: number;
  /** Soft failures (network / 5xx) before giving up on one message. */
  maxRetries?: number;
  /** When false, post() is a no-op (no Discord HTTP). Default true. */
  postingEnabled?: boolean;
  /** Test hook. Production waits with timers/promises. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Serialized posting queue for one channel. Paces under Discord's 5 msgs/5s channel
 * limit and waits out any pause `DiscordRest` is holding.
 */
export class DiscordPoster {
  private readonly rest: DiscordRest;
  private readonly path: string;
  private readonly minGapMs: number;
  private readonly maxRetries: number;
  private readonly postingEnabled: boolean;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  private lastSentAt = 0;
  private loggedDisabled = false;

  constructor(opts: DiscordPosterOptions) {
    this.rest = opts.rest;
    this.path = `/channels/${opts.channelId}/messages`;
    this.minGapMs = opts.minGapMs ?? 1200; // < 5/5s with headroom
    this.maxRetries = opts.maxRetries ?? 5;
    this.postingEnabled = opts.postingEnabled ?? true;
    this.sleepImpl = opts.sleepImpl ?? sleep;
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

    for (;;) {
      const pauseLeft = this.rest.pauseLeftMs();
      if (pauseLeft > 0) await this.sleepImpl(pauseLeft);

      const gap = this.minGapMs - (Date.now() - this.lastSentAt);
      if (gap > 0) await this.sleepImpl(gap);

      let reply: DiscordReply;
      try {
        reply = await this.rest.call(this.path, { body: message });
      } catch (err) {
        softFailures++;
        if (softFailures > this.maxRetries) {
          log.error('discord post failed permanently (network)', { error: String(err) });
          return null;
        }
        await this.sleepImpl(1000 * 2 ** (softFailures - 1));
        continue;
      }

      if (reply.limited) {
        // The third short limit in a row drops this message and leaves the pause on.
        if (reply.strikes >= 3) return null;
        continue;
      }

      const { res } = reply;
      // A refused message still used one of Discord's request slots.
      this.lastSentAt = Date.now();
      if (res.ok) {
        const body = (await res.json()) as { id?: string };
        return body.id ?? null;
      }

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
}
