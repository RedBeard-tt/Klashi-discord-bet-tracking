/**
 * Money = integer micro-dollars ($1.00 = 1_000_000).
 * Quantity = integer centi-contracts (1 contract = 100 cc).
 * Kalshi sends fixed-point decimal STRINGS; we parse digit-wise so no float ever
 * touches a monetary value. See docs/DESIGN.md section 3.
 */

export const MICRO_PER_DOLLAR = 1_000_000;
export const MICRO_PER_CENT = 10_000;
export const CC_PER_CONTRACT = 100;
/** Payout of one winning centi-contract: $1 per contract / 100. */
export const WIN_PAYOUT_MICRO_PER_CC = MICRO_PER_DOLLAR / CC_PER_CONTRACT;

function parseFixedPoint(s: string, scale: number, label: string): number {
  const m = /^(-?)(\d+)(?:\.(\d*))?$/.exec(s.trim());
  if (!m) throw new Error(`Invalid ${label} value: ${JSON.stringify(s)}`);
  const [, sign, whole, fracRaw = ''] = m;
  if (fracRaw.length > scale) {
    const excess = fracRaw.slice(scale);
    if (/[^0]/.test(excess)) {
      throw new Error(`${label} value ${JSON.stringify(s)} exceeds ${scale} decimal places`);
    }
  }
  const frac = fracRaw.slice(0, scale).padEnd(scale, '0');
  const units = Number(whole) * 10 ** scale + Number(frac);
  if (!Number.isSafeInteger(units)) throw new Error(`${label} value out of range: ${s}`);
  return sign === '-' ? -units : units;
}

/** "0.75" -> 750_000 micro-dollars. Accepts up to 6 decimals. */
export function parseDollarsToMicro(s: string): number {
  return parseFixedPoint(s, 6, 'dollars');
}

/** "278.00" -> 27_800 centi-contracts. Accepts up to 2 decimals. */
export function parseCountToCc(s: string): number {
  return parseFixedPoint(s, 2, 'count');
}

export function centsToMicro(cents: number): number {
  if (!Number.isSafeInteger(cents)) throw new Error(`Invalid cents value: ${cents}`);
  return cents * MICRO_PER_CENT;
}

/** micro-dollars -> "$12.34" (rounded to cents for display). Negative -> "-$12.34". */
export function formatMicroUsd(micro: number): string {
  const sign = micro < 0 ? '-' : '';
  const abs = Math.abs(micro);
  const cents = Math.round(abs / MICRO_PER_CENT);
  const d = Math.floor(cents / 100);
  const c = cents % 100;
  return `${sign}$${d}.${String(c).padStart(2, '0')}`;
}

/** micro-dollars price -> "75¢" style display for contract prices. */
export function formatPriceMicro(micro: number): string {
  const cents = micro / MICRO_PER_CENT;
  if (Number.isInteger(cents)) return `${cents}\u00A2`;
  return `${cents.toFixed(2)}\u00A2`;
}

/** centi-contracts -> "278" or "278.50" */
export function formatCc(cc: number): string {
  const whole = Math.trunc(cc / CC_PER_CONTRACT);
  const frac = Math.abs(cc % CC_PER_CONTRACT);
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, '0')}`;
}

/**
 * Proportional share of `total` for `part` out of `basis`, integer math,
 * rounded to nearest. Used for cost attribution on partial closes.
 */
export function proportionalShare(total: number, part: number, basis: number): number {
  if (basis === 0) return 0;
  // total * part can exceed 2^53 for extreme values; personal-scale amounts are
  // far below that (checked: 1e12 micro * 1e7 cc still < 2^63 but > 2^53), so use BigInt.
  const result = (BigInt(total) * BigInt(part) + BigInt(basis) / 2n) / BigInt(basis);
  return Number(result);
}
