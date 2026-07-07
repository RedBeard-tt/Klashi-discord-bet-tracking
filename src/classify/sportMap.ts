/**
 * Sport classification mapping - hand-editable data, grounded in real exchange
 * metadata captured by `npm run probe:series` (see docs/sport-mapping-evidence.json,
 * probed 2026-07-07: 2310 series in category "Sports").
 *
 * FINDINGS (what field carries the sport signal):
 *  - `series.category` is just "Sports" for every sports series - useless for the
 *    per-sport split, only useful for the sports/non-sports gate.
 *  - `series.tags` is the real signal: 94% of sports series carry exactly one tag
 *    naming the sport (Soccer 477, Basketball 444, Football 381, Baseball 175, ...).
 *  - 133/2310 series have no tags; most of those have recognizable ticker prefixes
 *    (KXNFL*, KXNBA*, KXMLB*, KXUCL*, ...) - hence the prefix fallback.
 *  - 14/2310 have multiple tags (e.g. [Hockey, Olympics], [Music, Soccer]); the
 *    TAG_PRIORITY order below resolves those (specific sport beats Music/Olympics).
 *  - Anything still unmatched inside category "Sports" falls back to "Other Sports".
 */

/** tag (lowercased) -> canonical sport name. Order = priority for multi-tag series. */
export const TAG_TO_SPORT: ReadonlyArray<readonly [string, string]> = [
  ['football', 'Football'],
  ['cfb', 'Football'],
  ['nfl', 'Football'],
  ['basketball', 'Basketball'],
  ['nba', 'Basketball'],
  ['baseball', 'Baseball'],
  ['mlb', 'Baseball'],
  ['soccer', 'Soccer'],
  ['hockey', 'Hockey'],
  ['nhl', 'Hockey'],
  ['tennis', 'Tennis'],
  ['golf', 'Golf'],
  ['mma', 'MMA'],
  ['ufc', 'MMA'],
  ['boxing', 'Boxing'],
  ['motorsport', 'Motorsport'],
  ['f1', 'Motorsport'],
  ['nascar', 'Motorsport'],
  ['cricket', 'Cricket'],
  ['esports', 'Esports'],
  ['video games', 'Esports'],
  ['rugby', 'Rugby'],
  ['lacrosse', 'Lacrosse'],
  ['table tennis', 'Table Tennis'],
  ['cycling', 'Cycling'],
  ['squash', 'Squash'],
  ['darts', 'Darts'],
  ['chess', 'Chess'],
  ['wrestling', 'Wrestling'],
  ['swimming', 'Swimming'],
  ['track and field', 'Track & Field'],
  ['athletics', 'Track & Field'],
  // deliberately low priority: only used when no specific sport tag exists
  ['olympics', 'Olympics'],
];

/**
 * Series-ticker prefix -> sport, for the ~6% of sports series without tags.
 * Matched with startsWith against the series ticker; longest prefixes first.
 * Evidence-backed prefixes from docs/sport-mapping-evidence.json.
 */
export const TICKER_PREFIX_TO_SPORT: ReadonlyArray<readonly [string, string]> = [
  ['KXNCAAMWRESTLING', 'Wrestling'],
  ['KXNBADRAFT', 'Basketball'],
  ['KXMLBWINS', 'Baseball'],
  ['KXNFLWINS', 'Football'],
  ['KXWNBA', 'Basketball'],
  ['KXNCAAF', 'Football'],
  ['KXNCAAB', 'Basketball'],
  ['KXNASCAR', 'Motorsport'],
  ['KXLIGUE', 'Soccer'],
  ['KXNFL', 'Football'],
  ['KXCFB', 'Football'],
  ['KXNBA', 'Basketball'],
  ['KXMLB', 'Baseball'],
  ['KXNHL', 'Hockey'],
  ['KXUCL', 'Soccer'],
  ['KXUEL', 'Soccer'],
  ['KXEPL', 'Soccer'],
  ['KXPGA', 'Golf'],
  ['KXUFC', 'MMA'],
  ['KXATP', 'Tennis'],
  ['KXWTA', 'Tennis'],
  ['KXF1', 'Motorsport'],
];

/** Sports-category gate value observed on the exchange. */
export const SPORTS_CATEGORY = 'sports';
export const FALLBACK_SPORT = 'Other Sports';
export const NON_SPORT_LABEL = 'Non-sports';

export function sportFromTags(tags: string[] | null | undefined): string | null {
  if (!tags || tags.length === 0) return null;
  const lowered = tags.map((t) => t.toLowerCase());
  for (const [tag, sport] of TAG_TO_SPORT) {
    if (lowered.includes(tag)) return sport;
  }
  return null;
}

export function sportFromTickerPrefix(seriesTicker: string): string | null {
  const upper = seriesTicker.toUpperCase();
  for (const [prefix, sport] of TICKER_PREFIX_TO_SPORT) {
    if (upper.startsWith(prefix)) return sport;
  }
  return null;
}
