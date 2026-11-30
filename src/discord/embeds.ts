import type { BetRow, LeaderboardRow } from '../db/index.js';
import type { MarketInfo } from '../classify/index.js';
import type { ImportedBet } from '../importPositions.js';
import { describeMarket, looksLikeTicker } from '../marketLine.js';
import { formatCc, formatMicroUsd, formatPriceMicro, proportionalShare, WIN_PAYOUT_MICRO_PER_CC } from '../money.js';
import { netPnlMicro } from '../db/index.js';

/**
 * Discord embed builders. Limits enforced per
 * .cursor/skills/agent-discord-skills/discord-send-message:
 * title <= 256, description <= 4096, field name <= 256, field value <= 1024,
 * max 25 fields, total embed <= 6000 chars.
 */

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordMessage {
  content?: string;
  embeds?: DiscordEmbed[];
}

const COLOR_BLUE = 3447003;
const COLOR_GREEN = 5763719;
const COLOR_RED = 15548997;
const COLOR_GREY = 9807270;
const COLOR_GOLD = 15844367;
const COLOR_ORANGE = 15105570;

const YES_EMOJI = '\u{1F7E2}'; // green circle
const NO_EMOJI = '\u{1F534}'; // red circle
const WIN_EMOJI = '\u2705'; // check mark
const LOSS_EMOJI = '\u274C'; // cross mark
const PUSH_EMOJI = '\u2796'; // heavy minus (voided / push)
const TROPHY = '\u{1F3C6}';
const MEDALS = ['\u{1F947}', '\u{1F948}', '\u{1F949}']; // gold / silver / bronze
const DOT = '\u00b7';
const TIMES = '\u00d7';
const NDASH = '\u2013';

const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max - 1) + '\u2026');

const signedUsd = (micro: number): string => `${micro >= 0 ? '+' : ''}${formatMicroUsd(micro)}`;

function displayName(bet: Pick<BetRow, 'user_name'>): string {
  return bet.user_name?.trim() || 'Someone';
}

/**
 * Legacy fallback: Kalshi used to pack every pick of a multivariate "combo"
 * market into one comma-joined title, each segment prefixed with `yes ` or `no `,
 * e.g. `yes Both Teams To Score,no France wins by more than 1.5 goals`.
 *
 * Prefer `MarketInfo.comboLegs` (from `mve_selected_legs`) when present.
 *
 * Returns one entry per leg, or null when the title is not a combo (fewer than two
 * legs, or the first segment lacks a yes/no prefix — so a normal title that merely
 * contains a comma like `Will X, Y happen?` is left untouched).
 *
 * A leg's own text may contain commas: we split on every comma, then merge any
 * segment that does not itself start with yes/no back into the previous leg,
 * restoring the comma we split on.
 */
export function parseComboLegs(title: string): { side: 'yes' | 'no'; text: string }[] | null {
  if (!title) return null;
  const segments = title.split(',');
  if (segments.length < 2) return null;

  const legs: { side: 'yes' | 'no'; text: string }[] = [];
  for (const seg of segments) {
    const m = /^\s*(yes|no)\s+([\s\S]*)$/i.exec(seg);
    if (m) {
      legs.push({ side: m[1]!.toLowerCase() as 'yes' | 'no', text: m[2]! });
    } else {
      // Not a new leg — it is a comma that lived inside the previous leg's text.
      if (legs.length === 0) return null; // first segment must open a leg
      legs[legs.length - 1]!.text += ',' + seg;
    }
  }

  if (legs.length < 2) return null;
  return legs.map((l) => ({ side: l.side, text: l.text.trim() }));
}

type ComboPick = { side: 'yes' | 'no'; text: string };

/**
 * Structured `mve_selected_legs` first; then the legacy comma-joined title
 * (`yes A,no B`) on market/event/yes subtitle.
 */
function packedLegs(market: MarketInfo | undefined): ComboPick[] | null {
  return (
    parseComboLegs(market?.marketTitle ?? '') ??
    parseComboLegs(market?.eventTitle ?? '') ??
    parseComboLegs(market?.yesSubTitle ?? '')
  );
}

/**
 * Structured legs first. A leg saved as a ticker (the lookup failed) uses the
 * packed title Kalshi already sent on the parlay, at the same index.
 */
function comboLegsOf(market: MarketInfo | undefined): ComboPick[] | null {
  const packed = packedLegs(market);
  if (market?.comboLegs && market.comboLegs.length >= 2) {
    return market.comboLegs.map((leg, i) => {
      const fallback = packed?.[i];
      const text = looksLikeTicker(leg.text) && fallback && fallback.side === leg.side ? fallback.text : leg.text;
      return { side: leg.side, text };
    });
  }
  return packed;
}

/** Leave room under Discord's 4096 description cap for the stake lines under the picks. */
const PICKS_MAX = 3800;

/**
 * A parlay pasted into one `/bets` or import line, which also carries the side
 * and the stake. Short enough that the whole line still fits in the description.
 */
const QUESTION_MAX = 3000;

function clipLegBlock(lines: string[], max: number): string {
  const full = lines.join('\n');
  if (full.length <= max) return full;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const restAfter = lines.length - (i + 1);
    const note = restAfter > 0 ? `\n\u2026and ${restAfter} more` : '';
    if (([...kept, lines[i]].join('\n') + note).length > max) {
      if (kept.length === 0) return lines[i]!.slice(0, Math.max(1, max - 1)) + '\u2026';
      return [...kept, `\u2026and ${lines.length - kept.length} more`].join('\n');
    }
    kept.push(lines[i]!);
  }
  return kept.join('\n');
}

/**
 * Human-readable market label. The side (YES/NO) is applied by the caller.
 * `no_sub_title` is not a second line: on sports it repeats the yes label,
 * and on 15-minute crypto the NO label is "Target price: TBD".
 */
function marketQuestion(
  _side: 'yes' | 'no',
  marketTicker: string,
  market: MarketInfo | undefined,
): string {
  const legs = comboLegsOf(market);
  if (legs) return clipLegBlock(legs.map((l) => `${l.side.toUpperCase()} ${l.text}`), QUESTION_MAX);

  return (
    describeMarket({
      eventTitle: market?.eventTitle,
      eventSubTitle: market?.eventSubTitle,
      marketTitle: market?.marketTitle,
      yesSubTitle: market?.yesSubTitle,
      scope: market?.scope,
      lineNote: market?.lineNote,
    }) || marketTicker
  );
}

function pickLine(side: 'yes' | 'no', text: string): string {
  const emoji = side === 'yes' ? YES_EMOJI : NO_EMOJI;
  return `${emoji} **${side.toUpperCase()}** ${DOT} ${text}`;
}

/**
 * The human-readable picks block shared by the new-bet and settlement embeds.
 * Combo markets render one line per leg; single markets render one line for the
 * market question tagged with the side actually bet.
 */
function picksBlock(bet: BetRow, market: MarketInfo | undefined): { text: string; combo: boolean } {
  const legs = comboLegsOf(market);
  if (legs) {
    return { text: clipLegBlock(legs.map((l) => pickLine(l.side, l.text)), PICKS_MAX), combo: true };
  }
  return { text: pickLine(bet.side, marketQuestion(bet.side, bet.market_ticker, market)), combo: false };
}

export function newBetEmbed(bet: BetRow, market: MarketInfo | undefined, opts: { backfilled?: boolean } = {}): DiscordMessage {
  const avgPriceMicro = bet.qty_cc > 0 ? Math.round((bet.cost_micro * 100) / bet.qty_cc) : 0;
  const stake = bet.cost_micro + bet.fees_micro;
  const toWin = bet.qty_cc * 10_000 - bet.cost_micro; // payout - cost, excl. fees
  const { text: picks, combo } = picksBlock(bet, market);

  // For a combo the leg lines already carry per-leg sides, so the size line names
  // the side of the position as a whole; single markets already showed it above.
  const sizeLine = combo
    ? `**${bet.side.toUpperCase()}** ${DOT} ${formatCc(bet.qty_cc)} ${TIMES} ${formatPriceMicro(avgPriceMicro)}`
    : `${formatCc(bet.qty_cc)} ${TIMES} ${formatPriceMicro(avgPriceMicro)}`;

  const description = [
    picks,
    '',
    sizeLine,
    opts.backfilled ? '_(backfilled \u2014 placed while tracker was offline)_' : undefined,
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  const embed: DiscordEmbed = {
    title: clip(`${displayName(bet)} placed a bet`, 256),
    color: COLOR_BLUE,
    description: clip(description, 4096),
    fields: [
      { name: 'Stake', value: formatMicroUsd(stake), inline: true },
      { name: 'To win', value: `+${formatMicroUsd(toWin)}`, inline: true },
    ],
    footer: { text: clip(bet.market_ticker, 256) },
    timestamp: new Date(bet.first_fill_ts_ms).toISOString(),
  };
  return { embeds: [embed] };
}

export function settlementEmbed(bet: BetRow, market: MarketInfo | undefined): DiscordMessage {
  const net = netPnlMicro(bet);
  const won = bet.status === 'settled_win' || bet.status === 'closed_early_win';
  const push = bet.status === 'voided';
  const early = bet.status.startsWith('closed_early');
  const name = displayName(bet);
  const netStr = signedUsd(net);

  const outcome = push ? `${name} pushed` : won ? `${name} won ${netStr}` : `${name} lost ${netStr}`;
  const { text: picks } = picksBlock(bet, market);

  const embed: DiscordEmbed = {
    title: clip(`${outcome}${early ? ' (closed early)' : ''}`, 256),
    color: push ? COLOR_GREY : won ? COLOR_GREEN : COLOR_RED,
    description: clip(picks, 4096),
    fields: [{ name: 'Net P&L', value: netStr, inline: true }],
    footer: { text: clip(bet.market_ticker, 256) },
    timestamp: new Date().toISOString(),
  };
  return { embeds: [embed] };
}

const PARTY = '\u{1F389}';

/**
 * Gold embed for a feature deploy. The commit title is the headline and the
 * body is the description, with a little ceremony so it reads like a channel
 * post. An empty message posts the title only.
 */
export function updateEmbed(title: string, message: string): DiscordMessage {
  const description = message.trim();
  const embed: DiscordEmbed = {
    color: COLOR_GOLD,
    footer: { text: 'Just shipped' },
    timestamp: new Date().toISOString(),
  };
  const trimmedTitle = title.trim();
  if (trimmedTitle) embed.title = clip(`${PARTY} ${trimmedTitle}`, 256);
  if (description) embed.description = clip(description, 4096);
  return { embeds: [embed] };
}

export function outsideSlipEmbed(slip: {
  id: number;
  display_name: string;
  platform: string;
  result: 'win' | 'loss' | 'push';
  stake_micro: number;
  payout_micro: number;
  note: string | null;
}): DiscordMessage {
  const net = slip.payout_micro - slip.stake_micro;
  const lines = [
    `Stake ${formatMicroUsd(slip.stake_micro)}`,
    `Cash back ${formatMicroUsd(slip.payout_micro)}`,
    `Net ${net >= 0 ? '+' : ''}${formatMicroUsd(net)}`,
  ];
  if (slip.note) lines.push(slip.note);
  lines.push('Counts on /outside only.');
  const color = slip.result === 'win' ? COLOR_GREEN : slip.result === 'loss' ? COLOR_RED : COLOR_GREY;
  const embed: DiscordEmbed = {
    title: clip(`${slip.display_name} · ${slip.platform} · ${slip.result}`, 256),
    color,
    description: clip(lines.join('\n'), 4096),
    footer: { text: `slip ${slip.id}` },
    timestamp: new Date().toISOString(),
  };
  return { embeds: [embed] };
}

export function leaderboardEmbed(
  rows: LeaderboardRow[],
  labels: { title?: string; empty?: string } = {},
): DiscordMessage {
  const totalNet = rows.reduce((acc, r) => acc + r.net_micro, 0);
  const totalW = rows.reduce((acc, r) => acc + r.wins, 0);
  const totalL = rows.reduce((acc, r) => acc + r.losses, 0);
  const totalP = rows.reduce((acc, r) => acc + r.pushes, 0);

  const record = (w: number, l: number, p: number, net: number) =>
    `${w}W${NDASH}${l}L${p ? ` (${p}P)` : ''} ${DOT} ${signedUsd(net)}`;

  // 25-field embed cap: when there are more users, the last field aggregates the
  // overflow so no one silently disappears from the board.
  const MAX_FIELDS = 25;
  const hasOverflow = rows.length > MAX_FIELDS;
  const shown = hasOverflow ? rows.slice(0, MAX_FIELDS - 1) : rows;
  const overflow = hasOverflow ? rows.slice(MAX_FIELDS - 1) : [];

  const rank = (i: number) => MEDALS[i] ?? `#${i + 1}`;
  const fields = shown.map((r, i) => ({
    name: clip(`${rank(i)} ${r.user_name}`, 256),
    value: clip(record(r.wins, r.losses, r.pushes, r.net_micro), 1024),
    inline: false,
  }));

  if (overflow.length) {
    const oW = overflow.reduce((a, r) => a + r.wins, 0);
    const oL = overflow.reduce((a, r) => a + r.losses, 0);
    const oP = overflow.reduce((a, r) => a + r.pushes, 0);
    const oNet = overflow.reduce((a, r) => a + r.net_micro, 0);
    fields.push({
      name: clip(`+${overflow.length} more`, 256),
      value: clip(record(oW, oL, oP, oNet), 1024),
      inline: false,
    });
  }

  const embed: DiscordEmbed = {
    title: labels.title ?? `${TROPHY} Leaderboard`,
    color: COLOR_GOLD,
    description:
      rows.length === 0
        ? (labels.empty ?? 'No settled bets yet.')
        : clip(`Overall: **${totalW}W${NDASH}${totalL}L${totalP ? ` (${totalP}P)` : ''}** ${DOT} net ${signedUsd(totalNet)}`, 4096),
    fields,
    timestamp: new Date().toISOString(),
  };
  return { embeds: [embed] };
}

/**
 * One neutral/blue summary posted when a user's pre-existing open positions are
 * imported as tracked bets (on first-run init or `/sync`). One line per bet: side
 * marker, market title (falling back to the ticker), quantity and cost. The line
 * list is clipped to the 4096-char description limit.
 */
export function importSummaryEmbed(
  userName: string,
  imported: ImportedBet[],
  marketInfoByTicker: Map<string, MarketInfo>,
): DiscordMessage {
  const name = userName?.trim() || 'Someone';
  const lines = imported.map((b) => {
    const emoji = b.side === 'yes' ? YES_EMOJI : NO_EMOJI;
    const info = marketInfoByTicker.get(b.ticker);
    const title = marketQuestion(b.side, b.ticker, info);
    return `${emoji} **${b.side.toUpperCase()}** ${DOT} ${title} ${DOT} ${formatCc(b.qtyCc)} for ${formatMicroUsd(b.costMicro)}`;
  });

  const embed: DiscordEmbed = {
    title: clip(`${name}'s active bets are now tracked`, 256),
    color: COLOR_BLUE,
    description: lines.length ? clipLegBlock(lines, 4096) : 'No active bets.',
    footer: { text: clip(`${imported.length} active bet${imported.length === 1 ? '' : 's'} imported`, 256) },
    timestamp: new Date().toISOString(),
  };
  return { embeds: [embed] };
}

/** Remaining (open) cost basis of a bet in micro-dollars, prorated for partial closes. */
function openCostMicro(bet: BetRow): number {
  return proportionalShare(bet.cost_micro, bet.open_qty_cc, bet.qty_cc);
}

function activeBetLine(bet: BetRow, market: MarketInfo | undefined): string {
  const emoji = bet.side === 'yes' ? YES_EMOJI : NO_EMOJI;
  const openCost = openCostMicro(bet);
  // Potential win mirrors newBetEmbed's "To win" (payout at $1/contract minus cost),
  // but on the still-open quantity only.
  const toWin = bet.open_qty_cc * WIN_PAYOUT_MICRO_PER_CC - openCost;
  return (
    `${emoji} **${bet.side.toUpperCase()}** ${DOT} ${marketQuestion(bet.side, bet.market_ticker, market)} ${DOT} ` +
    `${formatCc(bet.open_qty_cc)} ${DOT} ${formatMicroUsd(openCost)} ${DOT} win +${formatMicroUsd(toWin)}`
  );
}

function settledBetLine(bet: BetRow, market: MarketInfo | undefined): string {
  const net = netPnlMicro(bet);
  const won = bet.status === 'settled_win' || bet.status === 'closed_early_win';
  const push = bet.status === 'voided';
  const marker = push ? PUSH_EMOJI : won ? WIN_EMOJI : LOSS_EMOJI;
  return `${marker} ${marketQuestion(bet.side, bet.market_ticker, market)} ${DOT} ${signedUsd(net)}`;
}

/**
 * Assemble the `/bets` description: a mandatory totals line, then Active and Settled
 * sections. Kept within the 4096-char description limit by dropping trailing bet
 * lines and summarizing the remainder as "…and K more" (settled lines go first, so
 * open positions survive the clip).
 */
function assembleBetsDescription(totals: string, seq: { text: string; bet: boolean }[], max: number): string {
  const moreText = (k: number) => `\u2026and ${k} more`;
  const totalBets = seq.filter((s) => s.bet).length;

  const full = [totals, '', ...seq.map((s) => s.text)].join('\n');
  if (seq.length === 0) return totals;
  if (full.length <= max) return full;

  const kept: string[] = [totals, ''];
  let shownBets = 0;
  for (const line of seq) {
    const remainingIfStop = totalBets - shownBets; // current line not yet shown
    const moreNote = remainingIfStop > 0 ? '\n' + moreText(remainingIfStop) : '';
    const tentative = [...kept, line.text].join('\n') + moreNote;
    if (tentative.length > max) {
      kept.push(moreText(remainingIfStop));
      return clip(kept.join('\n'), max);
    }
    kept.push(line.text);
    if (line.bet) shownBets++;
  }
  return clip(kept.join('\n'), max);
}

/**
 * Ephemeral `/bets` view: every open position (marked YES/NO with quantity, open
 * stake, and potential win) followed by recently settled bets (W/L/push marker with
 * net P&L). The description leads with a totals line and is clipped to 4096 chars.
 */
export function userBetsEmbed(
  userName: string,
  bets: BetRow[],
  marketInfoByTicker: Map<string, MarketInfo>,
  settledTotals?: { count: number; netMicro: number },
): DiscordMessage {
  const name = userName?.trim() || 'Someone';
  const active = bets.filter((b) => b.status === 'open');
  const settled = bets.filter((b) => b.status !== 'open');

  const stakeTotal = active.reduce((acc, b) => acc + openCostMicro(b), 0);
  // The list is capped. The header uses the real settled count and net when the caller has them.
  const settledCount = settledTotals?.count ?? settled.length;
  const netTotal = settledTotals?.netMicro ?? settled.reduce((acc, b) => acc + netPnlMicro(b), 0);
  const totals =
    `**${active.length}** active (${formatMicroUsd(stakeTotal)} at stake) ${DOT} ` +
    `**${settledCount}** settled (net ${signedUsd(netTotal)})`;

  const seq: { text: string; bet: boolean }[] = [];
  if (active.length) {
    seq.push({ text: '**Active**', bet: false });
    for (const b of active) seq.push({ text: activeBetLine(b, marketInfoByTicker.get(b.market_ticker)), bet: true });
  }
  if (settled.length) {
    if (seq.length) seq.push({ text: '', bet: false });
    seq.push({ text: '**Settled**', bet: false });
    for (const b of settled) seq.push({ text: settledBetLine(b, marketInfoByTicker.get(b.market_ticker)), bet: true });
  }

  const embed: DiscordEmbed = {
    title: clip(`${name}'s tracked bets`, 256),
    color: COLOR_BLUE,
    description: assembleBetsDescription(totals, seq, 4096),
    timestamp: new Date().toISOString(),
  };
  return { embeds: [embed] };
}

export function opsAlertEmbed(text: string): DiscordMessage {
  return {
    embeds: [
      {
        title: 'Tracker status',
        description: clip(text, 4096),
        color: COLOR_ORANGE,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

/** Total character count Discord uses for the 6000-char embed limit. */
export function embedSize(e: DiscordEmbed): number {
  let n = (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0);
  for (const f of e.fields ?? []) n += f.name.length + f.value.length;
  return n;
}
