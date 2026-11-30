import { createHash } from 'node:crypto';
import { parseDollarsToMicro } from './money.js';

/** Discord attachment cap for a slip screenshot. */
export const MAX_SLIP_BYTES = 8 * 1024 * 1024;
export const SLIP_NOTE_MAX = 200;

export const SLIP_PLATFORMS = [
  { name: 'Hard Rock', value: 'hard_rock' },
  { name: 'PrizePicks', value: 'prizepicks' },
  { name: 'Underdog', value: 'underdog' },
  { name: 'DraftKings', value: 'draftkings' },
  { name: 'Other', value: 'other' },
] as const;

export type SlipResultName = 'win' | 'loss' | 'push';
export type SlipImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export class SlipReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlipReadError';
  }
}

const PLATFORM_LABELS = new Map<string, string>(SLIP_PLATFORMS.map((p) => [p.value, p.name]));

/** Book label stored on the row. "Other" requires a short name; a known book ignores it. */
export function resolveSlipPlatform(value: string, book: string | null): string | { error: string } {
  if (value === 'other') {
    const name = book?.trim() ?? '';
    if (!name) return { error: 'Name the book when platform is Other.' };
    if (name.length > 32) return { error: 'Book name has to be 32 characters or less.' };
    return name;
  }
  const label = PLATFORM_LABELS.get(value);
  if (!label) return { error: 'Pick a platform from the list.' };
  return label;
}

/** Strip $ and commas, then parse integer micro-dollars. Rejects negatives. */
export function parseSlipDollars(raw: string): number {
  const cleaned = raw.trim().replace(/[$,\s]/g, '');
  if (!cleaned || cleaned.startsWith('-')) {
    throw new SlipReadError('Use a dollar amount like 25 or 25.50.');
  }
  let micro: number;
  try {
    micro = parseDollarsToMicro(cleaned);
  } catch {
    throw new SlipReadError('Use a dollar amount like 25 or 25.50.');
  }
  if (micro < 0) throw new SlipReadError('Use a dollar amount like 25 or 25.50.');
  return micro;
}

/**
 * Payout is cash that came back, including the stake.
 * A win pays more than the stake, a push pays it back, a loss pays less
 * (or nothing). A lost bonus is stake 0 and payout 0.
 */
export function slipPayoutError(result: SlipResultName, stakeMicro: number, payoutMicro: number): string | null {
  if (result === 'win' && payoutMicro > stakeMicro) return null;
  if (result === 'push' && payoutMicro === stakeMicro) return null;
  if (result === 'loss' && payoutMicro < stakeMicro) return null;
  if (result === 'loss' && stakeMicro === 0 && payoutMicro === 0) return null;
  if (payoutMicro > stakeMicro) return 'Cash back is more than the stake. File it as a win.';
  if (payoutMicro === stakeMicro) return 'Cash back equals the stake. File it as a push.';
  return 'Cash back is less than the stake. File it as a loss.';
}

export function hashSlip(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sniffImageMime(bytes: Buffer): SlipImageMime | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export function slipFileName(mime: string): string {
  if (mime === 'image/png') return 'slip.png';
  if (mime === 'image/webp') return 'slip.webp';
  return 'slip.jpg';
}

const ALLOWED_DECLARED = new Set(['', 'application/octet-stream', 'image/png', 'image/jpeg', 'image/webp']);

function declaredMime(contentType: string | null): string {
  const base = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

export async function readSlipImage(
  attachment: { url: string; size: number | null; contentType: string | null },
  fetchImpl: typeof fetch,
): Promise<{ bytes: Buffer; mime: SlipImageMime }> {
  if (attachment.size == null || attachment.size < 1 || attachment.size > MAX_SLIP_BYTES) {
    throw new SlipReadError('Screenshot has to be 8MB or smaller.');
  }
  const declared = declaredMime(attachment.contentType);
  if (!ALLOWED_DECLARED.has(declared)) {
    throw new SlipReadError('Attach a png, jpeg, or webp screenshot.');
  }
  let res: Response;
  try {
    res = await fetchImpl(attachment.url);
  } catch {
    throw new SlipReadError('Could not download that screenshot.');
  }
  if (!res.ok) throw new SlipReadError('Could not download that screenshot.');
  const advertised = Number(res.headers.get('content-length'));
  if (Number.isFinite(advertised) && advertised > MAX_SLIP_BYTES) {
    throw new SlipReadError('Screenshot has to be 8MB or smaller.');
  }
  const bytes = await readCapped(res);
  const mime = sniffImageMime(bytes);
  if (!mime) throw new SlipReadError('Attach a png, jpeg, or webp screenshot.');
  if (declared.startsWith('image/') && declared !== mime) {
    throw new SlipReadError('That file does not match its image type.');
  }
  return { bytes, mime };
}

async function readCapped(res: Response): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_SLIP_BYTES) throw new SlipReadError('Screenshot has to be 8MB or smaller.');
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_SLIP_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SlipReadError('Screenshot has to be 8MB or smaller.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
