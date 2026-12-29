import { log } from '../log.js';
import { PICK_DOT_PNG } from './pickDotImages.js';
import type { DiscordRest } from './rest.js';

/** What a card prints in front of each pick. The color is how the pick did, not its side. */
export interface PickDots {
  placed: string;
  hit: string;
  miss: string;
  /** No result: unsettled, voided, sold early, or unreadable. */
  open: string;
}

/** Plain emoji dots, used until the images are ready and whenever Discord refuses them. */
export const FALLBACK_DOTS: PickDots = { placed: '\u26AA', hit: '\u{1F7E2}', miss: '\u{1F534}', open: '\u26AB' };

/**
 * Message tags for the four dot images. They are emojis owned by the bot's own
 * Discord app, found by name, and uploaded only when missing. Any failure, a rate-limit
 * pause included, returns the plain dots for all four until the next boot, so a card
 * never mixes the two. Never throws.
 */
export async function loadPickDots(opts: {
  rest: DiscordRest;
  /** One budget for every call together, so a slow Discord cannot hold up startup. */
  timeoutMs?: number;
}): Promise<PickDots> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);

  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const reply = await opts.rest.call(path, { body, signal });
    if (reply.limited) throw new Error('Discord rate limit');
    if (!reply.res.ok) throw new Error(`Discord answered ${reply.res.status}`);
    return reply.res.json();
  };

  try {
    const app = (await call('/applications/@me')) as { id: string };
    const emojiPath = `/applications/${app.id}/emojis`;
    const { items } = (await call(emojiPath)) as { items: { id: string; name: string }[] };

    const tag = async (name: keyof typeof PICK_DOT_PNG): Promise<string> => {
      const emoji =
        items.find((item) => item.name === name) ??
        ((await call(emojiPath, { name, image: `data:image/png;base64,${PICK_DOT_PNG[name]}` })) as { id: string });
      if (!emoji.id) throw new Error(`Discord returned no id for ${name}`);
      return `<:${name}:${emoji.id}>`;
    };
    // One at a time: the order is stable and a refusal stops the rest.
    const placed = await tag('pick_placed');
    const hit = await tag('pick_hit');
    const miss = await tag('pick_miss');
    const open = await tag('pick_open');
    return { placed, hit, miss, open };
  } catch (err) {
    log.warn('pick dot images unavailable, cards use plain dots', { error: String(err) });
    return FALLBACK_DOTS;
  }
}
