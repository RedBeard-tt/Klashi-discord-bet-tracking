/**
 * One readable line for a Kalshi contract.
 *
 * The exchange splits a bet across fields that each drop something:
 * `yes_sub_title` drops the period and the stat, `title` drops a crypto
 * strike, the event title holds the matchup, the date is on `sub_title`,
 * and overtime / extra time is only in `rules_primary`.
 */

const STOP = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'to', 'by', 'and', 'or', 'will', 'be', 'at', 'vs', 'for', 'with',
]);

/** Period, stat, and market-type words worth keeping from competition_scope. */
const IMPORTANT =
  /^(1st|2nd|3rd|4th|5th|6th|7th|8th|9th|first|second|third|fourth|fifth|half|halves|quarter|period|inning|innings|overtime|full|point|points|pts|assist|assists|ast|rebound|rebounds|reb|steal|steals|stl|block|blocks|blk|yard|yards|yds|goal|goals|touchdown|touchdowns|td|reception|receptions|double|triple|three|threes|3pt|spread|total|btts|h2h|passing|rushing|receiving|pra|season)$/;

const DOT = '\u00b7';

export interface MarketLineInput {
  eventTitle?: string;
  eventSubTitle?: string;
  marketTitle?: string;
  yesSubTitle?: string;
  /** `event.product_metadata.competition_scope`, e.g. "1st Half Winner". */
  scope?: string;
  /** Short clock note extracted from rules_primary. */
  lineNote?: string;
}

export function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[$£€]/g, '')
    .split(/[^a-z0-9.+]+/)
    .filter((t) => t.length > 0 && !STOP.has(t));
}

/** Short scope words and the words the titles actually use. */
const SAME: Record<string, string> = {
  '1st': 'first',
  td: 'touchdown',
  pts: 'point',
  points: 'point',
  reb: 'rebound',
  rebounds: 'rebound',
  ast: 'assist',
  assists: 'assist',
  yds: 'yard',
  yards: 'yard',
};

function word(token: string): string {
  return SAME[token] ?? token;
}

function covers(seen: Set<string>, token: string): boolean {
  const want = word(token);
  for (const have of seen) {
    const got = word(have);
    if (got === want) return true;
    if (got.length > 3 && want.length > 3 && (got.includes(want) || want.includes(got))) return true;
  }
  return false;
}

function seenFrom(parts: string[]): Set<string> {
  const seen = new Set<string>();
  for (const part of parts) for (const token of tokens(part)) seen.add(token);
  return seen;
}

/** A slate date. Kalshi puts these in parentheses on sports (`Nov 15`) and they are not the line. */
const SLATE_DATE =
  /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?$/i;

/**
 * Subtitle text the titles do not already carry.
 * A parenthetical slate date is dropped. A subtitle with no parentheses is the
 * contract window (`Nov 10 - 10:30PM EST to 10:45PM EST`) and is kept.
 */
export function dateHint(sub: string | undefined): string | undefined {
  const text = sub?.trim();
  if (!text) return undefined;
  const paren = text.match(/\(([^)]+)\)\s*$/);
  if (!paren) return text;
  const inner = paren[1]!.trim();
  if (SLATE_DATE.test(inner)) return undefined;
  return inner;
}

/**
 * Clock language that the short titles leave out.
 * shortcut: only overtime and soccer extra time, add a phrase when a new rules sentence changes the bet.
 */
export function lineNoteFromRules(rules: string | undefined): string {
  const text = (rules ?? '').toLowerCase();
  if (text.includes('including overtime')) return 'including overtime';
  if (text.includes('excluding overtime')) return 'excluding overtime';
  if (text.includes('does not include extra time')) return 'no extra time or penalties';
  return '';
}

export function looksLikeTicker(text: string): boolean {
  return /^KX[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(text.trim());
}

function usefulLabel(s: string | undefined): string | undefined {
  const text = s?.trim();
  if (!text) return undefined;
  if (/^target price:\s*tbd$/i.test(text)) return undefined;
  return text;
}

function scopeIfNeeded(scope: string | undefined, seen: Set<string>): string | undefined {
  const text = scope?.trim();
  if (!text) return undefined;
  const important = tokens(text).filter((t) => IMPORTANT.test(t));
  if (important.length === 0) return undefined;
  return important.some((t) => !covers(seen, t)) ? text : undefined;
}

function noteIfNeeded(note: string | undefined, soFar: string): string | undefined {
  const text = note?.trim();
  if (!text) return undefined;
  const low = soFar.toLowerCase();
  if (/overtime/.test(text) && /overtime/.test(low)) return undefined;
  if (/extra time/.test(text) && /reg time|regulation/.test(low)) return undefined;
  return text;
}

/** Join the pieces that each add a word the earlier pieces do not already say. */
export function describeMarket(input: MarketLineInput): string {
  const head = [input.eventTitle, input.marketTitle, usefulLabel(input.yesSubTitle)]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s));
  const seen = seenFrom(head);
  const scope = scopeIfNeeded(input.scope, seen);
  const soFar = [...head, scope].filter(Boolean).join(' ');
  const note = noteIfNeeded(input.lineNote, soFar);
  const date = dateHint(input.eventSubTitle);
  return joinAdding([...head, scope, note, date]);
}

function joinAdding(parts: (string | undefined)[]): string {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const text = part?.trim();
    if (!text) continue;
    const words = tokens(text);
    if (words.length > 0 && words.every((word) => covers(seen, word))) continue;
    kept.push(text);
    for (const word of words) seen.add(word);
  }
  return kept.join(` ${DOT} `);
}
