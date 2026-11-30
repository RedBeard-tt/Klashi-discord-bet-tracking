import { setTimeout as sleep } from 'node:timers/promises';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { OutsideSlipInsert, OutsideSlipRow } from '../db/index.js';
import { KalshiClient } from '../kalshi/client.js';
import { log } from '../log.js';
import { formatMicroUsd } from '../money.js';
import {
  SLIP_NOTE_MAX,
  SLIP_PLATFORMS,
  SlipReadError,
  hashSlip,
  parseSlipDollars,
  readSlipImage,
  resolveSlipPlatform,
  slipFileName,
  slipPayoutError,
  type SlipResultName,
} from '../slips.js';
import { outsideSlipEmbed, type DiscordEmbed, type DiscordMessage } from './embeds.js';

const MODAL_ID = 'register_modal';
const REGISTER_OPEN_MODAL_ID = 'register_open_modal';
const FIELD_API_KEY = 'api_key_id';
const FIELD_PRIVATE_KEY = 'private_key';

/** Official Kalshi profile page where users create API keys. */
export const KALSHI_API_KEYS_URL = 'https://kalshi.com/account/profile';

/**
 * The runtime the bot drives. Implemented by the orchestrator (src/index.ts).
 * Everything credential-related is server-side here; the bot only handles the
 * Discord interaction surface.
 */
export interface TrackerController {
  /** Persist creds keyed by Discord id and (re)start the pipeline; returns final tracked name. */
  register(input: {
    discordUserId: string;
    desiredName: string;
    apiKeyId: string;
    privateKeyPem: string;
  }): Promise<string>;
  /** Stop + delete by Discord id (history kept). Returns removed name, or null if not registered. */
  unregister(discordUserId: string): Promise<string | null>;
  /** Import the caller's pre-existing open positions. null if the caller is not registered. */
  sync(discordUserId: string): Promise<{ name: string; imported: number } | null>;
  /** Every tracked user (env + registered) with live listener connectivity. */
  statusList(): { name: string; source: 'env' | 'registered'; connected: boolean; keyRejected?: boolean }[];
  /**
   * Resolve the target user (explicit `name`, else the caller's registered name) and
   * build their tracked-bets embed. Name resolution + classifier lookups live in the
   * app so the bot handler stays thin. See {@link ListBetsResult}.
   */
  listBets(input: ListBetsInput): Promise<ListBetsResult>;
  postLeaderboardNow(): Promise<void>;
  /** File one settled slip from another book. `'duplicate'` when the screenshot hash already exists. */
  recordOutsideSlip(input: OutsideSlipInsert): Promise<{ slip: OutsideSlipRow } | { duplicate: true }>;
  setOutsideSlipMessage(id: number, messageId: string): Promise<void>;
  /** Remove the caller's slip and its channel message. Omit id for the newest. */
  undoOutsideSlip(discordUserId: string, slipId?: number): Promise<OutsideSlipRow | null>;
  postOutsideLeaderboardNow(): Promise<void>;
  /** Non-ephemeral channel notice via the existing DiscordPoster ops embed. */
  announce(text: string): Promise<void>;
}

export interface ListBetsInput {
  /** Discord id of the caller, used to default to their own registered name. */
  discordUserId: string;
  /** Optional explicit tracked display name (case-insensitive match). */
  name?: string;
}

/**
 * Result of {@link TrackerController.listBets}:
 * - `{ name, embed }` — the user has tracked bets to show.
 * - `{ name, empty: true }` — the user is known but has no tracked bets yet.
 * - `{ error }` — an ephemeral guidance / not-found message to relay verbatim.
 */
export type ListBetsResult =
  | { name: string; embed: DiscordMessage }
  | { name: string; empty: true }
  | { error: string };

/** Validates submitted creds against Kalshi. Injectable so tests avoid the network. */
export type CredentialValidator = (creds: {
  restBase: string;
  apiKeyId: string;
  privateKeyPem: string;
}) => Promise<void>;

export interface SlipAttachment {
  url: string;
  size: number | null;
  contentType: string | null;
}

export interface BotDeps {
  restBase: string;
  /** Bets channel. `/slip` is refused everywhere else. Missing means refuse. */
  betsChannelId?: string;
  controller: TrackerController;
  validate?: CredentialValidator;
  fetchImpl?: typeof fetch;
}

/**
 * Thin view of a discord.js interaction the handlers depend on. Keeping the handlers
 * over this interface (instead of the concrete interaction) makes them unit-testable
 * with plain fakes and no live gateway.
 */
export interface ThinInteraction {
  readonly user: { id: string; username: string; displayName?: string | null };
  readonly member: { displayName?: string | null } | null;
  /** Channel the command was typed in. Null when the interaction has none. */
  readonly channelId?: string | null;
  readonly fields?: { getTextInputValue(customId: string): string };
  /** Slash-command options (chat input commands only). */
  readonly options?: {
    getString(name: string): string | null;
    getAttachment?(name: string): SlipAttachment | null;
  };
  reply(opts: {
    content?: string;
    embeds?: DiscordEmbed[];
    ephemeral?: boolean;
    components?: unknown[];
  }): Promise<unknown>;
  editReply(opts: {
    content?: string;
    embeds?: DiscordEmbed[];
    files?: { name: string; data: Buffer }[];
  }): Promise<unknown>;
  deferReply(opts: { ephemeral?: boolean }): Promise<unknown>;
  showModal(modal: unknown): Promise<unknown>;
}

// ---- pure helpers (unit-tested directly) ----

/**
 * Normalize a pasted PEM: accept literal `\n` escapes (Railway-style), trim, and
 * require a PRIVATE KEY header. Throws on anything that is not a PEM private key.
 */
export function normalizePem(raw: string): string {
  const pem = (raw ?? '').replace(/\\n/g, '\n').trim();
  if (!pem.includes('PRIVATE KEY')) {
    throw new Error('input does not contain a PRIVATE KEY PEM block');
  }
  return pem;
}

/** Pick a tracker name that does not collide with any already-taken name. */
export function disambiguateName(base: string, taken: Set<string>): string {
  const clean = base.trim() || 'Player';
  if (!taken.has(clean)) return clean;
  for (let i = 2; ; i++) {
    const candidate = `${clean} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}

function resolveDisplayName(i: ThinInteraction): string {
  return i.member?.displayName || i.user.displayName || i.user.username;
}

const defaultValidate: CredentialValidator = async ({ restBase, apiKeyId, privateKeyPem }) => {
  const client = new KalshiClient({ restBase, apiKeyId, privateKeyPem, maxRetries: 1 });
  await client.getBalance();
};

// ---- command / modal builders ----

export function slashCommands(): unknown[] {
  return [
    new SlashCommandBuilder().setName('register').setDescription('Register your Kalshi key so your bets post here'),
    new SlashCommandBuilder().setName('unregister').setDescription('Stop tracking your bets and delete your stored key'),
    new SlashCommandBuilder().setName('sync').setDescription('Import any active bets you already hold on Kalshi'),
    new SlashCommandBuilder().setName('leaderboard').setDescription('Post the current leaderboard'),
    new SlashCommandBuilder().setName('status').setDescription('Show who is being tracked and their connection status'),
    new SlashCommandBuilder()
      .setName('bets')
      .setDescription('Privately show a user\u2019s tracked bets (defaults to you)')
      .addStringOption((o) => o.setName('user').setDescription('Tracked display name (defaults to you)').setRequired(false)),
    new SlashCommandBuilder()
      .setName('slip')
      .setDescription('File a settled bet from another book. It counts on /outside only.')
      .addAttachmentOption((o) => o.setName('image').setDescription('Screenshot of the settled slip').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('platform')
          .setDescription('Where the bet was placed')
          .setRequired(true)
          .addChoices(...SLIP_PLATFORMS.map((p) => ({ name: p.name, value: p.value }))),
      )
      .addStringOption((o) =>
        o
          .setName('result')
          .setDescription('How the slip settled')
          .setRequired(true)
          .addChoices(
            { name: 'Win', value: 'win' },
            { name: 'Loss', value: 'loss' },
            { name: 'Push', value: 'push' },
          ),
      )
      .addStringOption((o) => o.setName('stake').setDescription('Stake in dollars, like 25 or 25.50').setRequired(true))
      .addStringOption((o) =>
        o
          .setName('payout')
          .setDescription('Cash back including stake. A loss is what came back, or 0.')
          .setRequired(true),
      )
      .addStringOption((o) => o.setName('note').setDescription('Short label, such as the game').setRequired(false))
      .addStringOption((o) => o.setName('book').setDescription('Book name when platform is Other').setRequired(false)),
    new SlashCommandBuilder()
      .setName('slip-undo')
      .setDescription('Remove one of your outside slips')
      .addStringOption((o) =>
        o.setName('slip').setDescription('Slip id from the footer. Omit to remove your latest.').setRequired(false),
      ),
    new SlashCommandBuilder().setName('outside').setDescription('Post the leaderboard of bets filed from other books'),
  ].map((c) => c.toJSON());
}

/** Ephemeral `/register` prompt: link to Kalshi API Keys + button that opens the modal. */
export function buildRegisterPrompt(): {
  content: string;
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Kalshi API Keys').setURL(KALSHI_API_KEYS_URL),
    new ButtonBuilder().setCustomId(REGISTER_OPEN_MODAL_ID).setStyle(ButtonStyle.Primary).setLabel('I have my key'),
  );
  return {
    content: [
      '**How to get your Kalshi API key**',
      '1. Open the link below (Profile Settings).',
      '2. Scroll to **API Keys** → **Create New API Key**.',
      '3. Copy the **API Key ID** shown on screen.',
      '4. Download/save the **private key** (`.key` / PEM). Kalshi only shows it once.',
      '',
      '**RSA or Ed25519 PEM** — paste the full key (`BEGIN PRIVATE KEY` / `BEGIN RSA PRIVATE KEY`). New Kalshi keys are often Ed25519; older ones are usually RSA. Both work here.',
      '',
      'When you have both, click **I have my key**.',
    ].join('\n'),
    components: [row],
  };
}

export function buildRegisterModal(): ModalBuilder {
  const apiKey = new TextInputBuilder()
    .setCustomId(FIELD_API_KEY)
    .setLabel('Kalshi API Key ID')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setPlaceholder(`Create at ${KALSHI_API_KEYS_URL}`);
  const privateKey = new TextInputBuilder()
    .setCustomId(FIELD_PRIVATE_KEY)
    .setLabel('Private Key (RSA or Ed25519 PEM)')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(4000) // a 2048-bit PKCS#8 PEM fits comfortably
    .setPlaceholder('Paste full PEM including BEGIN/END lines');
  return new ModalBuilder()
    .setCustomId(MODAL_ID)
    .setTitle('Register your Kalshi key')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(apiKey),
      new ActionRowBuilder<TextInputBuilder>().addComponents(privateKey),
    );
}

// ---- interaction handlers (pure-ish; tested with fake interactions) ----

/**
 * `/register` -> ephemeral prompt with Kalshi API Keys link, then a button opens the
 * modal (keys never travel as command options/messages). Discord modals cannot host
 * clickable links, so the link lives on this prompt instead.
 */
export async function handleRegisterCommand(i: ThinInteraction): Promise<void> {
  const prompt = buildRegisterPrompt();
  await i.reply({ content: prompt.content, components: prompt.components, ephemeral: true });
}

/** Button from the register prompt -> present the credential modal. */
export async function handleRegisterOpenModal(i: ThinInteraction): Promise<void> {
  await i.showModal(buildRegisterModal());
}

export async function handleRegisterModal(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });

  const apiKeyId = (i.fields?.getTextInputValue(FIELD_API_KEY) ?? '').trim();
  const rawPem = i.fields?.getTextInputValue(FIELD_PRIVATE_KEY) ?? '';

  if (!apiKeyId) {
    await i.editReply({ content: 'API Key ID is required.' });
    return;
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = normalizePem(rawPem);
  } catch {
    await i.editReply({
      content: "That doesn't look like a private key. Paste the full PEM, including the BEGIN/END PRIVATE KEY lines.",
    });
    return;
  }

  const validate = deps.validate ?? defaultValidate;
  try {
    await validate({ restBase: deps.restBase, apiKeyId, privateKeyPem });
  } catch (err) {
    // Never echo the submitted key back.
    log.warn('registration credential validation failed', { error: String(err) });
    await i.editReply({
      content: 'Could not authenticate those credentials with Kalshi. Double-check the API Key ID and private key, then try again.',
    });
    return;
  }

  const name = await deps.controller.register({
    discordUserId: i.user.id,
    desiredName: resolveDisplayName(i),
    apiKeyId,
    privateKeyPem,
  });

  await i.editReply({
    content:
      `You're registered as ${name} — your bets will post here. I've imported any active bets you ` +
      `already held; run /sync anytime to re-check. Revoke anytime with /unregister.`,
  });
  await deps.controller.announce(`${name} joined the tracker`);
}

export async function handleSync(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });
  const result = await deps.controller.sync(i.user.id);
  if (!result) {
    await i.editReply({ content: 'Only registered users can sync. Use /register first.' });
    return;
  }
  const msg =
    result.imported === 0
      ? 'Synced — no untracked active bets found.'
      : `Synced — imported ${result.imported} active bet${result.imported === 1 ? '' : 's'}.`;
  await i.editReply({ content: msg });
}

export async function handleUnregister(i: ThinInteraction, deps: BotDeps): Promise<void> {
  // Acknowledge first — Discord requires a response within ~3s.
  await i.deferReply({ ephemeral: true });
  const name = await deps.controller.unregister(i.user.id);
  if (!name) {
    await i.editReply({ content: "You're not registered, so there's nothing to remove." });
    return;
  }
  await i.editReply({
    content: 'Unregistered. Your stored key was deleted; your past bets stay on the leaderboard.',
  });
  await deps.controller.announce(`${name} left the tracker`);
}

export async function handleLeaderboard(i: ThinInteraction, deps: BotDeps): Promise<void> {
  // Acknowledge before posting — leaderboard post can wait on Discord rate limits.
  await i.deferReply({ ephemeral: true });
  await deps.controller.postLeaderboardNow();
  await i.editReply({ content: 'Posted the leaderboard.' });
}

export async function handleStatus(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });
  const rows = deps.controller.statusList();
  const body =
    rows.length === 0
      ? 'No users are being tracked yet. Use /register to add yourself.'
      : rows
          .map((r) => {
            const rejected =
              r.source === 'env'
                ? 'key rejected — replace the USER_<n> key in Railway and restart'
                : 'key rejected and deleted — run /register with a new key';
            const state = r.keyRejected ? rejected : r.connected ? 'connected' : 'disconnected';
            return `- ${r.name} (${r.source}): ${state}`;
          })
          .join('\n');
  await i.editReply({ content: body });
}

/** `/bets [user]` -> ephemerally show the target user's tracked bets. */
export async function handleBets(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });
  const name = i.options?.getString('user')?.trim() || undefined;
  const result = await deps.controller.listBets({ discordUserId: i.user.id, name });
  if ('error' in result) {
    await i.editReply({ content: result.error });
    return;
  }
  if ('empty' in result) {
    await i.editReply({ content: `No tracked bets yet for ${result.name}.` });
    return;
  }
  await i.editReply({ embeds: result.embed.embeds });
}

const SLIP_RESULTS = new Set<SlipResultName>(['win', 'loss', 'push']);

function messageIdOf(sent: unknown): string | null {
  if (sent && typeof sent === 'object' && 'id' in sent && typeof (sent as { id: unknown }).id === 'string') {
    return (sent as { id: string }).id;
  }
  return null;
}

/** `/slip` files one settled bet from another book onto the outside board. */
export async function handleSlip(i: ThinInteraction, deps: BotDeps): Promise<void> {
  if (!deps.betsChannelId || i.channelId !== deps.betsChannelId) {
    await i.reply({ content: 'File slips in the bets channel.', ephemeral: true });
    return;
  }
  await i.deferReply({ ephemeral: false });
  const who = resolveDisplayName(i);
  try {
    const platformRaw = i.options?.getString('platform') ?? '';
    const resultRaw = i.options?.getString('result') ?? '';
    const noteRaw = i.options?.getString('note');
    const bookRaw = i.options?.getString('book');
    if (!SLIP_RESULTS.has(resultRaw as SlipResultName)) {
      await i.editReply({ content: 'Result has to be win, loss, or push.' });
      return;
    }
    const result = resultRaw as SlipResultName;
    const platform = resolveSlipPlatform(platformRaw, bookRaw ?? null);
    if (typeof platform !== 'string') {
      await i.editReply({ content: platform.error });
      return;
    }
    if (noteRaw && noteRaw.trim().length > SLIP_NOTE_MAX) {
      await i.editReply({ content: 'Note has to be 200 characters or less.' });
      return;
    }
    let stakeMicro: number;
    let payoutMicro: number;
    try {
      stakeMicro = parseSlipDollars(i.options?.getString('stake') ?? '');
      payoutMicro = parseSlipDollars(i.options?.getString('payout') ?? '');
    } catch (err) {
      const content = err instanceof SlipReadError ? err.message : 'Use a dollar amount like 25 or 25.50.';
      await i.editReply({ content });
      return;
    }
    const payoutError = slipPayoutError(result, stakeMicro, payoutMicro);
    if (payoutError) {
      await i.editReply({ content: payoutError });
      return;
    }
    const attachment = i.options?.getAttachment?.('image') ?? null;
    if (!attachment) {
      await i.editReply({ content: 'Attach a png, jpeg, or webp screenshot.' });
      return;
    }
    const image = await readSlipImage(attachment, deps.fetchImpl ?? fetch);
    const recorded = await deps.controller.recordOutsideSlip({
      discordUserId: i.user.id,
      displayName: who,
      platform,
      result,
      stakeMicro,
      payoutMicro,
      note: noteRaw?.trim() || null,
      slipHash: hashSlip(image.bytes),
      imageMime: image.mime,
    });
    if ('duplicate' in recorded) {
      await i.editReply({ content: 'This screenshot is already filed.' });
      return;
    }
    let sent: unknown;
    try {
      sent = await i.editReply({
        embeds: outsideSlipEmbed(recorded.slip).embeds,
        files: [{ name: slipFileName(image.mime), data: image.bytes }],
      });
    } catch (err) {
      await deps.controller.undoOutsideSlip(i.user.id, recorded.slip.id);
      log.warn(`${who}: slip reply failed, row removed`, { user: who, error: String(err) });
      await i.editReply({ content: 'Could not post the slip, so it was not recorded.' }).catch(() => undefined);
      return;
    }
    const messageId = messageIdOf(sent);
    if (messageId) {
      await deps.controller.setOutsideSlipMessage(recorded.slip.id, messageId);
    } else {
      log.warn(`${who}: slip posted without a message id`, { user: who, slip: recorded.slip.id });
    }
  } catch (err) {
    const content = err instanceof SlipReadError ? err.message : 'Could not file that slip.';
    log.error(`${who}: slip failed`, { user: who, error: String(err) });
    await i.editReply({ content }).catch(() => undefined);
  }
}

/** `/slip-undo` removes the caller's latest slip, or the id in the footer. */
export async function handleSlipUndo(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });
  const raw = i.options?.getString('slip')?.trim();
  let slipId: number | undefined;
  if (raw) {
    if (!/^\d+$/.test(raw)) {
      await i.editReply({ content: 'Slip id has to be the number in the slip footer.' });
      return;
    }
    slipId = Number(raw);
    if (!Number.isSafeInteger(slipId)) {
      await i.editReply({ content: 'Slip id has to be the number in the slip footer.' });
      return;
    }
  }
  const removed = await deps.controller.undoOutsideSlip(i.user.id, slipId);
  if (!removed) {
    await i.editReply({
      content: slipId ? 'That slip is not yours, or it is already gone.' : 'You have no outside slips to remove.',
    });
    return;
  }
  const net = removed.payout_micro - removed.stake_micro;
  const shown = `${net >= 0 ? '+' : ''}${formatMicroUsd(net)}`;
  await i.editReply({ content: `Removed slip ${removed.id}: ${removed.platform}, ${removed.result}, ${shown} net.` });
}

/** `/outside` posts the other-books board to the bets channel. */
export async function handleOutside(i: ThinInteraction, deps: BotDeps): Promise<void> {
  await i.deferReply({ ephemeral: true });
  await deps.controller.postOutsideLeaderboardNow();
  await i.editReply({ content: 'Posted the outside leaderboard.' });
}

// ---- gateway wiring (not unit-tested; failures are non-fatal) ----

function adapt(i: ChatInputCommandInteraction | ModalSubmitInteraction | ButtonInteraction): ThinInteraction {
  const memberDisplayName =
    i.member && typeof (i.member as { displayName?: unknown }).displayName === 'string'
      ? ((i.member as { displayName: string }).displayName)
      : null;
  return {
    user: { id: i.user.id, username: i.user.username, displayName: i.user.displayName },
    member: memberDisplayName === null ? null : { displayName: memberDisplayName },
    channelId: i.channelId,
    fields: i.isModalSubmit() ? { getTextInputValue: (id: string) => i.fields.getTextInputValue(id) } : undefined,
    options: i.isChatInputCommand()
      ? {
          getString: (name: string) => i.options.getString(name),
          getAttachment: (name: string) => {
            const file = i.options.getAttachment(name);
            if (!file) return null;
            return { url: file.url, size: file.size, contentType: file.contentType ?? null };
          },
        }
      : undefined,
    reply: (opts) =>
      i.reply({
        content: opts.content,
        embeds: opts.embeds as never,
        components: opts.components as never,
        flags: opts.ephemeral ? MessageFlags.Ephemeral : undefined,
      }),
    editReply: (opts) =>
      i.editReply({
        content: opts.content,
        embeds: opts.embeds as never,
        files: opts.files?.map((f) => ({ attachment: f.data, name: f.name })),
      }),
    deferReply: (opts) => i.deferReply({ flags: opts.ephemeral ? MessageFlags.Ephemeral : undefined }),
    showModal: (modal) => {
      if (i.isChatInputCommand() || i.isButton()) return i.showModal(modal as ModalBuilder);
      throw new Error('showModal is only supported on chat and button interactions');
    },
  };
}

export interface TrackerBotOptions {
  botToken: string;
  guildId?: string;
  deps: BotDeps;
  /** Injectable for tests; defaults to a real discord.js Client. Called again on each login retry. */
  clientFactory?: () => Client;
  /** Waits between failed gateway logins. The last value repeats. */
  loginRetryDelaysMs?: number[];
  /** How long one login attempt may take before it is abandoned. */
  loginAttemptTimeoutMs?: number;
}

/**
 * Describe the bot token's shape without revealing it. A real token is three
 * dot-separated segments; a quoted, `Bot `-prefixed, or truncated env var is refused
 * with the same 401 as a reset one, and only the shape tells those apart.
 */
export function describeBotToken(token: string): string {
  if (token.length === 0) return 'empty';
  const notes = [`${token.length} chars`, `${token.split('.').length} parts`];
  if (token !== token.trim()) notes.push('surrounding whitespace');
  if (/^["']|["']$/.test(token)) notes.push('wrapped in quotes');
  if (/^Bot\s/i.test(token)) notes.push("'Bot ' prefix");
  return notes.join(', ');
}

/** Wait out a real gateway ban. A short schedule delay is only the floor. */
export function nextGatewayDelayMs(scheduleDelayMs: number, retryAfterMs: number): number {
  const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
  return Math.min(MAX_WAIT_MS, Math.max(scheduleDelayMs, retryAfterMs));
}

/**
 * Discord allows a bot a fixed number of gateway identifies per rolling day and names
 * the reset time once they are gone. Nothing changes until then, so the retry schedule
 * has to stretch to that instant instead of probing every five minutes all day.
 * Returns 0 for any other failure.
 */
export function sessionResetDelayMs(error: string, nowMs: number): number {
  const match = /not enough sessions remaining[\s\S]*?resets at (\S+)/i.exec(error);
  if (!match) return 0;
  const resetMs = Date.parse(match[1] ?? '');
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return 0;
  // A minute past the reset, so clock skew cannot spend the first new session on a refusal.
  return resetMs - nowMs + 60_000;
}

/** A 12-hour wait reported in seconds is unreadable in the log viewer. */
export function describeDelayMs(ms: number): string {
  if (ms < 2 * 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 2 * 60 * 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/**
 * Logs into the Discord gateway and serves the slash commands. Everything here is
 * best-effort: if login or command registration fails, we warn and carry on — bet
 * posting runs over REST and does not need the gateway.
 */
export class TrackerBot {
  private client: Client | null = null;
  private stopped = false;
  /** Set when Discord tells the gateway route to wait longer than a short bucket limit. */
  private gatewayRetryAfterMs = 0;

  constructor(private readonly opts: TrackerBotOptions) {}

  async start(): Promise<void> {
    log.info(`discord gateway login starting (token: ${describeBotToken(this.opts.botToken)})`);
    const pending = this.loginLoop();
    const timeoutMs = this.opts.loginAttemptTimeoutMs ?? 20_000;
    // Bound the first attempt so a stuck Discord identify cannot block Kalshi listeners.
    const connected = await Promise.race([pending.then(() => true), sleep(timeoutMs).then(() => false)]);
    if (!connected) {
      log.warn('discord gateway login still pending after 20s; continuing startup (commands may lag)');
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      await this.client?.destroy();
    } catch {
      /* already gone */
    }
    this.client = null;
  }

  /**
   * discord.js waits out the full retry_after on GET /gateway/bot inside login().
   * A long ban there never resolves, so slash commands stay dead while channel
   * posts (a separate HTTP client) keep working. Reject that wait and try again.
   */
  private createClient(): Client {
    if (this.opts.clientFactory) return this.opts.clientFactory();
    return new Client({
      intents: [GatewayIntentBits.Guilds],
      rest: {
        rejectOnRateLimit: (info) => {
          if (info.retryAfter <= 15_000) return false;
          this.gatewayRetryAfterMs = info.retryAfter;
          log.warn(
            `discord gateway rate limited for ${Math.round(info.retryAfter / 1000)}s on ${info.route}` +
              `${info.global ? ' (global)' : ''}; not waiting it out`,
            { retryAfterMs: info.retryAfter, route: info.route, global: info.global },
          );
          return true;
        },
      },
    });
  }

  private wireClient(client: Client): void {
    // An EventEmitter with no 'error' listener rethrows what it emits, and an uncaught
    // exception exits the process. discord.js emits here for every gateway and REST
    // problem, so without this a refused login takes the whole tracker down.
    client.on(Events.Error, (err: unknown) =>
      log.warn(`discord gateway client error: ${err instanceof Error ? err.message : String(err)}`, {
        error: String(err),
      }),
    );
    client.on(Events.ShardError, (err: unknown, shardId: number) =>
      log.warn(`discord shard ${shardId} error: ${err instanceof Error ? err.message : String(err)}`, {
        shardId,
        error: String(err),
      }),
    );
    client.once(Events.ClientReady, (ready) => {
      void this.registerCommands(ready).catch((err) =>
        log.warn(`slash command registration failed: ${err instanceof Error ? err.message : String(err)}`, {
          error: String(err),
        }),
      );
    });
    client.on(Events.InteractionCreate, (interaction) =>
      void this.route(interaction).catch((err) => log.error('interaction handler failed', { error: String(err) })),
    );
  }

  private async loginLoop(): Promise<void> {
    const delays = this.opts.loginRetryDelaysMs ?? [30_000, 60_000, 120_000, 300_000];
    let attempt = 0;
    while (!this.stopped) {
      const client = this.createClient();
      this.client = client;
      this.wireClient(client);
      try {
        await this.loginOnce(client);
        if (this.stopped) {
          await client.destroy().catch(() => undefined);
          return;
        }
        log.info('discord gateway connected');
        return;
      } catch (err) {
        // The reason belongs in the message text: the Railway phone view hides the
        // structured fields, and this is the only place that says why commands are dead.
        const reason = err instanceof Error ? err.message : String(err);
        log.warn(`discord gateway login failed (attempt ${attempt + 1}): ${reason}`, {
          attempt,
          error: reason,
        });
        await client.destroy().catch(() => undefined);
        if (this.client === client) this.client = null;
        if (this.stopped) return;
        const scheduleDelay = delays[Math.min(attempt, delays.length - 1)] ?? 30_000;
        const sessionWait = sessionResetDelayMs(reason, Date.now());
        const delay = nextGatewayDelayMs(Math.max(scheduleDelay, sessionWait), this.gatewayRetryAfterMs);
        this.gatewayRetryAfterMs = 0;
        attempt++;
        log.warn(`discord gateway login retry in ${describeDelayMs(delay)}`, { delayMs: delay });
        await sleep(delay);
      }
    }
  }

  private loginOnce(client: Client): Promise<string> {
    const timeoutMs = this.opts.loginAttemptTimeoutMs ?? 20_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`discord gateway login timed out after ${timeoutMs}ms`)), timeoutMs);
      client.login(this.opts.botToken).then(
        (token) => {
          clearTimeout(timer);
          resolve(token);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  private async registerCommands(client: Client<true>): Promise<void> {
    const commands = slashCommands() as never;
    // set(commands, guildId) scopes to a guild (instant); the two-arg overload needs
    // a defined guildId, so the global path calls the single-arg form.
    if (this.opts.guildId) {
      await client.application.commands.set(commands, this.opts.guildId);
    } else {
      await client.application.commands.set(commands);
    }
    log.info('slash commands registered', { scope: this.opts.guildId ? 'guild' : 'global' });
  }

  private async route(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand()) {
      const thin = adapt(interaction);
      switch (interaction.commandName) {
        case 'register':
          return handleRegisterCommand(thin);
        case 'unregister':
          return handleUnregister(thin, this.opts.deps);
        case 'sync':
          return handleSync(thin, this.opts.deps);
        case 'leaderboard':
          return handleLeaderboard(thin, this.opts.deps);
        case 'status':
          return handleStatus(thin, this.opts.deps);
        case 'bets':
          return handleBets(thin, this.opts.deps);
        case 'slip':
          return handleSlip(thin, this.opts.deps);
        case 'slip-undo':
          return handleSlipUndo(thin, this.opts.deps);
        case 'outside':
          return handleOutside(thin, this.opts.deps);
        default:
          return;
      }
    }
    if (interaction.isButton() && interaction.customId === REGISTER_OPEN_MODAL_ID) {
      return handleRegisterOpenModal(adapt(interaction));
    }
    if (interaction.isModalSubmit() && interaction.customId === MODAL_ID) {
      return handleRegisterModal(adapt(interaction), this.opts.deps);
    }
  }
}
