import { log } from '../log.js';
import { LEG_ICON_PNG } from './legIconImages.js';
import type { DiscordRest } from './rest.js';

/** What a card prints in front of each leg of a lost parlay. */
export interface LegIcons {
  hit: string;
  miss: string;
  open: string;
}

/** Uncolored marks, used until the images are ready and whenever Discord refuses them. */
export const TEXT_LEG_ICONS: LegIcons = { hit: '[\u2713]', miss: '[x]', open: '[-]' };

/**
 * Message tags for the three leg images. They are emojis owned by the bot's own
 * Discord app, found by name, and uploaded only when missing. Any failure, a rate-limit
 * pause included, returns the text marks for all three until the next boot, so a card
 * never mixes the two. Never throws.
 */
export async function loadLegIcons(opts: {
  rest: DiscordRest;
  /** One budget for every call together, so a slow Discord cannot hold up startup. */
  timeoutMs?: number;
}): Promise<LegIcons> {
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

    const tag = async (name: keyof typeof LEG_ICON_PNG): Promise<string> => {
      const emoji =
        items.find((item) => item.name === name) ??
        ((await call(emojiPath, { name, image: `data:image/png;base64,${LEG_ICON_PNG[name]}` })) as { id: string });
      if (!emoji.id) throw new Error(`Discord returned no id for ${name}`);
      return `<:${name}:${emoji.id}>`;
    };
    // One at a time: the order is stable and a refusal stops the rest.
    const hit = await tag('leg_hit');
    const miss = await tag('leg_miss');
    const open = await tag('leg_open');
    return { hit, miss, open };
  } catch (err) {
    log.warn('parlay leg images unavailable, cards use text brackets', { error: String(err) });
    return TEXT_LEG_ICONS;
  }
}
