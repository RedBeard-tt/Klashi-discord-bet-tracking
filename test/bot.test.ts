import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'discord.js';
import {
  TrackerBot,
  KALSHI_API_KEYS_URL,
  buildRegisterModal,
  buildRegisterPrompt,
  disambiguateName,
  handleBets,
  handleLeaderboard,
  handleOutside,
  handleRegisterCommand,
  handleRegisterModal,
  handleRegisterOpenModal,
  handleStatus,
  handleSlip,
  handleSlipUndo,
  handleSync,
  handleUnregister,
  slashCommands,
  describeBotToken,
  describeDelayMs,
  nextGatewayDelayMs,
  sessionResetDelayMs,
  normalizePem,
  type BotDeps,
  type ThinInteraction,
  type TrackerController,
} from '../src/discord/bot.js';
import type { DiscordEmbed } from '../src/discord/embeds.js';

const VALID_PEM = '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----';

/** Fake controller with sensible defaults; override per test. */
function fakeController(overrides: Partial<TrackerController> = {}): TrackerController {
  return {
    register: vi.fn(async () => 'Alice'),
    unregister: vi.fn(async () => 'Alice'),
    sync: vi.fn(async () => ({ name: 'Alice', imported: 0 })),
    statusList: vi.fn(() => []),
    listBets: vi.fn(async () => ({ name: 'Alice', empty: true as const })),
    postLeaderboardNow: vi.fn(async () => {}),
    recordOutsideSlip: vi.fn(async () => ({ duplicate: true as const })),
    setOutsideSlipMessage: vi.fn(async () => {}),
    undoOutsideSlip: vi.fn(async () => null),
    postOutsideLeaderboardNow: vi.fn(async () => {}),
    announce: vi.fn(async () => {}),
    ...overrides,
  };
}

interface FakeInteraction extends ThinInteraction {
  replies: string[];
  edits: string[];
  replyEmbeds: DiscordEmbed[];
  editEmbeds: DiscordEmbed[];
  replyComponents: unknown[];
  editFiles: { name: string; data: Buffer }[];
  deferred: boolean;
  modalShown: boolean;
  lastReplyEphemeral?: boolean;
  lastDeferEphemeral?: boolean;
}

function fakeInteraction(opts: {
  fields?: Record<string, string>;
  options?: Record<string, string | null>;
  memberDisplayName?: string | null;
  userDisplayName?: string | null;
  username?: string;
  userId?: string;
  channelId?: string | null;
  attachment?: { url: string; size: number | null; contentType: string | null } | null;
  /** Null means the reply has no message id. */
  editId?: string | null;
  /** Throw when the reply includes a file, so the fallback text reply still works. */
  editThrows?: boolean;
} = {}): FakeInteraction {
  const state = {
    replies: [] as string[],
    edits: [] as string[],
    replyEmbeds: [] as DiscordEmbed[],
    editEmbeds: [] as DiscordEmbed[],
    replyComponents: [] as unknown[],
    editFiles: [] as { name: string; data: Buffer }[],
    deferred: false,
    modalShown: false,
    lastReplyEphemeral: undefined as boolean | undefined,
    lastDeferEphemeral: undefined as boolean | undefined,
  };
  const hasOptions = opts.options !== undefined || opts.attachment !== undefined;
  return {
    ...state,
    user: { id: opts.userId ?? 'u1', username: opts.username ?? 'user1', displayName: opts.userDisplayName ?? null },
    member: opts.memberDisplayName === undefined ? null : { displayName: opts.memberDisplayName },
    channelId: opts.channelId ?? null,
    fields: opts.fields ? { getTextInputValue: (id: string) => opts.fields![id] ?? '' } : undefined,
    options: hasOptions
      ? {
          getString: (name: string) => opts.options?.[name] ?? null,
          getAttachment: () => opts.attachment ?? null,
        }
      : undefined,
    async reply(o) {
      if (o.content !== undefined) this.replies.push(o.content);
      if (o.embeds) this.replyEmbeds.push(...o.embeds);
      if (o.components) this.replyComponents.push(...o.components);
      this.lastReplyEphemeral = o.ephemeral;
    },
    async editReply(o) {
      if (o.content !== undefined) this.edits.push(o.content);
      if (o.embeds) this.editEmbeds.push(...o.embeds);
      if (o.files) this.editFiles.push(...o.files);
      if (opts.editThrows && o.files) throw new Error('discord down');
      if (opts.editId === null) return undefined;
      return { id: opts.editId ?? 'msg-1' };
    },
    async deferReply(o) {
      this.deferred = true;
      this.lastDeferEphemeral = o.ephemeral;
    },
    async showModal() {
      this.modalShown = true;
    },
  } as FakeInteraction;
}

describe('normalizePem', () => {
  it('accepts a real multiline PEM', () => {
    expect(normalizePem(VALID_PEM)).toBe(VALID_PEM);
  });

  it('converts literal \\n escapes to newlines and trims', () => {
    const escaped = '  -----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----  ';
    const out = normalizePem(escaped);
    expect(out).toBe('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
    expect(out.includes('\\n')).toBe(false);
  });

  it('rejects text without a PRIVATE KEY header', () => {
    expect(() => normalizePem('just some text')).toThrow();
    expect(() => normalizePem('')).toThrow();
  });
});

describe('disambiguateName', () => {
  it('returns the base name when free', () => {
    expect(disambiguateName('Alice', new Set())).toBe('Alice');
  });

  it('appends a numeric suffix on collision', () => {
    expect(disambiguateName('Alice', new Set(['Alice']))).toBe('Alice (2)');
    expect(disambiguateName('Alice', new Set(['Alice', 'Alice (2)']))).toBe('Alice (3)');
  });

  it('falls back to Player for a blank name', () => {
    expect(disambiguateName('   ', new Set())).toBe('Player');
  });
});

describe('handleRegisterCommand', () => {
  it('replies ephemerally with the Kalshi API Keys link and open-modal button', async () => {
    const i = fakeInteraction();
    await handleRegisterCommand(i);
    expect(i.modalShown).toBe(false);
    expect(i.lastReplyEphemeral).toBe(true);
    expect(i.replies[0]).toMatch(/API key/i);
    expect(i.replyComponents).toHaveLength(1);
  });
});

describe('buildRegisterPrompt', () => {
  it('includes a link button to the Kalshi API Keys page', () => {
    const prompt = buildRegisterPrompt();
    const row = prompt.components[0]!.toJSON() as {
      components: Array<{ style: number; url?: string; label?: string }>;
    };
    const link = row.components.find((c) => c.url === KALSHI_API_KEYS_URL);
    expect(link).toBeDefined();
    expect(link!.label).toMatch(/API Keys/i);
  });

  it('explains how to find the key on Kalshi and that RSA or Ed25519 works', () => {
    const { content } = buildRegisterPrompt();
    expect(content).toMatch(/API Keys/i);
    expect(content).toMatch(/Create New API Key/i);
    expect(content).toMatch(/API Key ID/i);
    expect(content).toMatch(/RSA/i);
    expect(content).toMatch(/Ed25519/i);
  });
});

describe('buildRegisterModal', () => {
  it('mentions the Kalshi API Keys URL in the API Key ID placeholder', () => {
    const modal = buildRegisterModal().toJSON() as {
      components: Array<{ components: Array<{ placeholder?: string }> }>;
    };
    const placeholder = modal.components[0]?.components[0]?.placeholder ?? '';
    expect(placeholder).toContain(KALSHI_API_KEYS_URL);
  });
});

describe('handleRegisterOpenModal', () => {
  it('shows the modal', async () => {
    const i = fakeInteraction();
    await handleRegisterOpenModal(i);
    expect(i.modalShown).toBe(true);
  });
});

describe('handleRegisterModal', () => {
  const deps = (overrides: Partial<BotDeps> = {}): BotDeps => ({
    restBase: 'http://kalshi.test',
    controller: fakeController(),
    validate: vi.fn(async () => {}),
    ...overrides,
  });

  it('registers on the happy path and announces the join', async () => {
    const controller = fakeController({ register: vi.fn(async () => 'Bob') });
    const validate = vi.fn(async () => {});
    const i = fakeInteraction({
      fields: { api_key_id: 'key-1', private_key: VALID_PEM },
      memberDisplayName: 'Bobby',
    });
    await handleRegisterModal(i, deps({ controller, validate }));

    expect(i.deferred).toBe(true);
    expect(validate).toHaveBeenCalledWith({ restBase: 'http://kalshi.test', apiKeyId: 'key-1', privateKeyPem: VALID_PEM });
    expect(controller.register).toHaveBeenCalledWith({
      discordUserId: 'u1',
      desiredName: 'Bobby',
      apiKeyId: 'key-1',
      privateKeyPem: VALID_PEM,
    });
    expect(controller.announce).toHaveBeenCalledWith('Bob joined the tracker');
    expect(i.edits.at(-1)).toContain("registered as Bob");
  });

  it('rejects an invalid PEM without echoing it or validating', async () => {
    const controller = fakeController();
    const validate = vi.fn(async () => {});
    const i = fakeInteraction({ fields: { api_key_id: 'key-1', private_key: 'not a key' } });
    await handleRegisterModal(i, deps({ controller, validate }));

    expect(validate).not.toHaveBeenCalled();
    expect(controller.register).not.toHaveBeenCalled();
    const msg = i.edits.at(-1)!;
    expect(msg.toLowerCase()).toContain('private key');
    expect(msg).not.toContain('not a key');
  });

  it('rejects credentials that fail Kalshi validation', async () => {
    const controller = fakeController();
    const validate = vi.fn(async () => {
      throw new Error('401 unauthorized');
    });
    const i = fakeInteraction({ fields: { api_key_id: 'bad', private_key: VALID_PEM } });
    await handleRegisterModal(i, deps({ controller, validate }));

    expect(validate).toHaveBeenCalled();
    expect(controller.register).not.toHaveBeenCalled();
    const msg = i.edits.at(-1)!;
    expect(msg).toContain('Kalshi');
    expect(msg).not.toContain(VALID_PEM);
  });

  it('requires an API key id', async () => {
    const controller = fakeController();
    const i = fakeInteraction({ fields: { api_key_id: '   ', private_key: VALID_PEM } });
    await handleRegisterModal(i, deps({ controller }));
    expect(controller.register).not.toHaveBeenCalled();
    expect(i.edits.at(-1)).toContain('API Key ID is required');
  });
});

describe('handleUnregister', () => {
  it('confirms removal and announces the departure', async () => {
    const controller = fakeController({ unregister: vi.fn(async () => 'Carol') });
    const i = fakeInteraction({ userId: 'u9' });
    await handleUnregister(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(controller.unregister).toHaveBeenCalledWith('u9');
    expect(i.edits.at(-1)).toContain('Unregistered');
    expect(controller.announce).toHaveBeenCalledWith('Carol left the tracker');
  });

  it('handles an unknown (never-registered) user', async () => {
    const controller = fakeController({ unregister: vi.fn(async () => null) });
    const i = fakeInteraction();
    await handleUnregister(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(i.edits.at(-1)).toContain("not registered");
    expect(controller.announce).not.toHaveBeenCalled();
  });
});

describe('handleSync', () => {
  it('imports active bets for a registered caller and reports the count', async () => {
    const controller = fakeController({ sync: vi.fn(async () => ({ name: 'Alice', imported: 2 })) });
    const i = fakeInteraction({ userId: 'u1' });
    await handleSync(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(controller.sync).toHaveBeenCalledWith('u1');
    expect(i.edits.at(-1)).toContain('2');
  });

  it('reports when there are no untracked active bets', async () => {
    const controller = fakeController({ sync: vi.fn(async () => ({ name: 'Alice', imported: 0 })) });
    const i = fakeInteraction();
    await handleSync(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)!.toLowerCase()).toContain('no untracked active bets found');
  });

  it('rejects an unregistered caller', async () => {
    const controller = fakeController({ sync: vi.fn(async () => null) });
    const i = fakeInteraction();
    await handleSync(i, { restBase: 'x', controller });
    expect(controller.sync).toHaveBeenCalled();
    expect(i.edits.at(-1)!.toLowerCase()).toContain('register');
  });
});

describe('handleLeaderboard', () => {
  it('posts the leaderboard and confirms ephemerally', async () => {
    const controller = fakeController();
    const i = fakeInteraction();
    await handleLeaderboard(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(controller.postLeaderboardNow).toHaveBeenCalled();
    expect(i.edits.at(-1)).toContain('Posted');
  });
});

describe('handleStatus', () => {
  it('lists tracked users with connectivity and source', async () => {
    const controller = fakeController({
      statusList: vi.fn(() => [
        { name: 'Alice', source: 'env', connected: true },
        { name: 'Bob', source: 'registered', connected: false },
      ]),
    });
    const i = fakeInteraction();
    await handleStatus(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    const msg = i.edits.at(-1)!;
    expect(msg).toContain('Alice (env): connected');
    expect(msg).toContain('Bob (registered): disconnected');
  });

  it('tells a rejected key to re-register', async () => {
    const controller = fakeController({
      statusList: vi.fn(() => [{ name: 'Cara', source: 'registered', connected: false, keyRejected: true }]),
    });
    const i = fakeInteraction();
    await handleStatus(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)).toContain('Cara (registered): key rejected and deleted — run /register with a new key');
  });

  it('points a rejected env key at Railway instead of /register', async () => {
    const controller = fakeController({
      statusList: vi.fn(() => [{ name: 'Dan', source: 'env', connected: false, keyRejected: true }]),
    });
    const i = fakeInteraction();
    await handleStatus(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)).toContain('Dan (env): key rejected — replace the USER_<n> key in Railway and restart');
  });

  it('shows a friendly message when nobody is tracked', async () => {
    const controller = fakeController({ statusList: vi.fn(() => []) });
    const i = fakeInteraction();
    await handleStatus(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(i.edits.at(-1)).toContain('No users are being tracked');
  });
});

describe('handleBets', () => {
  it("defaults to the caller (no user option) and shows their bets embed", async () => {
    const embed = { embeds: [{ title: "Alice's tracked bets", description: 'body' }] };
    const controller = fakeController({ listBets: vi.fn(async () => ({ name: 'Alice', embed })) });
    const i = fakeInteraction({ userId: 'u1' });
    await handleBets(i, { restBase: 'x', controller });
    expect(i.deferred).toBe(true);
    expect(controller.listBets).toHaveBeenCalledWith({ discordUserId: 'u1', name: undefined });
    expect(i.editEmbeds.at(-1)!.title).toBe("Alice's tracked bets");
  });

  it('passes an explicit (trimmed) user option through', async () => {
    const embed = { embeds: [{ title: "Bob's tracked bets" }] };
    const controller = fakeController({ listBets: vi.fn(async () => ({ name: 'Bob', embed })) });
    const i = fakeInteraction({ options: { user: '  Bob  ' } });
    await handleBets(i, { restBase: 'x', controller });
    expect(controller.listBets).toHaveBeenCalledWith({ discordUserId: 'u1', name: 'Bob' });
    expect(i.editEmbeds.at(-1)!.title).toBe("Bob's tracked bets");
  });

  it('relays the guidance message for an unregistered caller with no name', async () => {
    const controller = fakeController({
      listBets: vi.fn(async () => ({ error: 'Pass a name (e.g. `/bets user:Alice`) or use `/register` to link your Kalshi account.' })),
    });
    const i = fakeInteraction();
    await handleBets(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)!.toLowerCase()).toContain('register');
    expect(i.editEmbeds).toHaveLength(0);
  });

  it('reports the empty case without an embed', async () => {
    const controller = fakeController({ listBets: vi.fn(async () => ({ name: 'Alice', empty: true as const })) });
    const i = fakeInteraction();
    await handleBets(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)!.toLowerCase()).toContain('no tracked bets yet for alice');
    expect(i.editEmbeds).toHaveLength(0);
  });

  it('retries gateway login after a rate-limit rejection', async () => {
    let n = 0;
    const bot = new TrackerBot({
      botToken: 't',
      deps: { restBase: 'https://example.test', controller: fakeController() },
      loginRetryDelaysMs: [10],
      loginAttemptTimeoutMs: 1_000,
      clientFactory: () => {
        const attempt = ++n;
        return {
          once() {
            return this;
          },
          on() {
            return this;
          },
          async login() {
            if (attempt === 1) throw new Error('You are being rate limited.');
            return 't';
          },
          async destroy() {},
        } as unknown as Client;
      },
    });
    await bot.start();
    expect(n).toBe(2);
    await bot.stop();
  });

  it('waits out a long gateway retry_after instead of probing early', () => {
    expect(nextGatewayDelayMs(30_000, 2_401_050)).toBe(2_401_050);
    expect(nextGatewayDelayMs(30_000, 0)).toBe(30_000);
  });

  it('listens for client errors so an emitted one cannot crash the process', async () => {
    let created: EventEmitter | null = null;
    const bot = new TrackerBot({
      botToken: 't',
      deps: { restBase: 'https://example.test', controller: fakeController() },
      loginAttemptTimeoutMs: 1_000,
      clientFactory: () => {
        const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
        client.login = async () => 't';
        client.destroy = async () => undefined;
        created = client;
        return client as unknown as Client;
      },
    });
    await bot.start();

    // An EventEmitter with no 'error' listener rethrows whatever it emits.
    const emitter = created as unknown as EventEmitter;
    expect(() => emitter.emit('error', new Error('gateway refused'))).not.toThrow();
    expect(emitter.emit('error', new Error('gateway refused'))).toBe(true);
    expect(emitter.emit('shardError', new Error('shard died'), 0)).toBe(true);
    await bot.stop();
  });

  it('waits for the daily session reset instead of probing all day', () => {
    const now = Date.parse('2026-11-08T18:03:45.462Z');
    const err =
      'Not enough sessions remaining to spawn 1 shards; only 0 remaining; ' +
      'resets at 2026-11-09T06:42:11.967Z';
    const wait = sessionResetDelayMs(err, now);
    // The reset is ~12.6h out; a minute of padding keeps the retry off the boundary.
    expect(wait).toBe(Date.parse('2026-11-09T06:42:11.967Z') - now + 60_000);
    expect(nextGatewayDelayMs(Math.max(30_000, wait), 0)).toBe(wait);
  });

  it('ignores a reset time that is unparseable, missing, or already past', () => {
    const now = Date.parse('2026-11-08T18:03:45.462Z');
    expect(sessionResetDelayMs('An invalid token was provided.', now)).toBe(0);
    expect(sessionResetDelayMs('Not enough sessions remaining; resets at soon', now)).toBe(0);
    expect(
      sessionResetDelayMs('Not enough sessions remaining; resets at 2026-11-08T00:00:00.000Z', now),
    ).toBe(0);
  });

  it('reports a long wait in units a human reads', () => {
    expect(describeDelayMs(30_000)).toBe('30s');
    expect(describeDelayMs(300_000)).toBe('5 min');
    expect(describeDelayMs(12.6 * 3_600_000)).toBe('12.6 h');
  });

  it('describes a bot token by shape without revealing it', () => {
    const real = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GaBcDe.fFgHiJkLmNoPqRsTuVwXyZ0123456789abc';
    expect(describeBotToken(real)).toBe(`${real.length} chars, 3 parts`);
    expect(describeBotToken(real)).not.toContain('GaBcDe');
    expect(describeBotToken('')).toBe('empty');
    expect(describeBotToken(`"${real}"`)).toContain('wrapped in quotes');
    expect(describeBotToken(`${real}\n`)).toContain('surrounding whitespace');
    expect(describeBotToken(`Bot ${real}`)).toContain("'Bot ' prefix");
    expect(describeBotToken('MTIzNDU2Nzg5MDEyMzQ1Njc4')).toContain('1 parts');
  });

  it('registers /slip with the attachment required and ahead of optional options', () => {
    const commands = slashCommands() as Array<{
      name: string;
      description: string;
      options?: Array<{ name: string; description: string; required?: boolean; type?: number }>;
    }>;
    for (const command of commands) {
      expect(command.description.length).toBeLessThanOrEqual(100);
      for (const option of command.options ?? []) {
        expect(option.description.length).toBeLessThanOrEqual(100);
      }
    }
    const slip = commands.find((c) => c.name === 'slip');
    expect(slip?.options?.map((o) => o.name)).toEqual(['image', 'platform', 'result', 'stake', 'payout', 'note', 'book']);
    const firstOptional = slip!.options!.findIndex((o) => !o.required);
    expect(slip!.options!.slice(0, firstOptional).every((o) => o.required)).toBe(true);
    expect(slip!.options!.slice(firstOptional).every((o) => !o.required)).toBe(true);
    expect(slip!.options![0]).toMatchObject({ name: 'image', type: 11, required: true });
    expect(commands.some((c) => c.name === 'slip-undo')).toBe(true);
    expect(commands.some((c) => c.name === 'outside')).toBe(true);
  });

  it('relays the not-found error for an unknown name', async () => {
    const controller = fakeController({ listBets: vi.fn(async () => ({ error: 'No tracked bets found for Zed.' })) });
    const i = fakeInteraction({ options: { user: 'Zed' } });
    await handleBets(i, { restBase: 'x', controller });
    expect(i.edits.at(-1)).toContain('No tracked bets found for Zed');
  });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function slipInteraction(over: {
  options?: Record<string, string | null>;
  channelId?: string | null;
  attachment?: { url: string; size: number | null; contentType: string | null } | null;
  editThrows?: boolean;
  editId?: string | null;
} = {}) {
  return fakeInteraction({
    channelId: over.channelId === undefined ? 'bets' : over.channelId,
    userDisplayName: 'tjpta',
    options: {
      platform: 'prizepicks',
      result: 'win',
      stake: '10',
      payout: '25.50',
      note: 'Mahomes',
      book: null,
      ...over.options,
    },
    attachment:
      over.attachment === undefined
        ? { url: 'https://cdn.example/slip.png', size: PNG.length, contentType: 'image/png' }
        : over.attachment,
    editThrows: over.editThrows,
    editId: over.editId,
  });
}

describe('outside slip commands', () => {
  const fetchImpl = (async () => new Response(PNG, { status: 200 })) as typeof fetch;

  it('refuses a slip typed outside the bets channel', async () => {
    const controller = fakeController();
    const i = slipInteraction({ channelId: 'elsewhere' });
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(i.deferred).toBe(false);
    expect(i.lastReplyEphemeral).toBe(true);
    expect(i.replies[0]).toContain('bets channel');
    expect(controller.recordOutsideSlip).not.toHaveBeenCalled();
  });

  it('rejects a bad dollar string after deferring in public', async () => {
    const controller = fakeController();
    const i = slipInteraction({ options: { stake: '$nope' } });
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(i.deferred).toBe(true);
    expect(i.lastDeferEphemeral).toBe(false);
    expect(i.edits.at(-1)).toContain('25 or 25.50');
    expect(controller.recordOutsideSlip).not.toHaveBeenCalled();
  });

  it('rejects a win whose cash back is not more than the stake', async () => {
    const controller = fakeController();
    const i = slipInteraction({ options: { result: 'win', stake: '50', payout: '20' } });
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(i.edits.at(-1)).toContain('File it as a loss');
    expect(controller.recordOutsideSlip).not.toHaveBeenCalled();
  });

  it('files a slip, posts the screenshot, and stores the message id', async () => {
    const slip = {
      id: 7,
      discord_user_id: 'u1',
      display_name: 'tjpta',
      platform: 'PrizePicks',
      result: 'win' as const,
      stake_micro: 10_000_000,
      payout_micro: 25_500_000,
      note: 'Mahomes',
      slip_hash: 'abc',
      image_mime: 'image/png',
      message_id: null,
      created_at: 1,
    };
    const controller = fakeController({
      recordOutsideSlip: vi.fn(async () => ({ slip })),
    });
    const i = slipInteraction();
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(controller.recordOutsideSlip).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'PrizePicks', result: 'win', stakeMicro: 10_000_000, payoutMicro: 25_500_000 }),
    );
    expect(i.editFiles).toEqual([{ name: 'slip.png', data: PNG }]);
    expect(i.editEmbeds[0]?.footer?.text).toBe('slip 7');
    expect(i.editEmbeds[0]?.description).toContain('Counts on /outside only.');
    expect(i.editEmbeds[0]?.description).toContain('+$15.50');
    expect(controller.setOutsideSlipMessage).toHaveBeenCalledWith(7, 'msg-1');
  });

  it('says when the screenshot was already filed', async () => {
    const controller = fakeController({ recordOutsideSlip: vi.fn(async () => ({ duplicate: true as const })) });
    const i = slipInteraction();
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(i.edits.at(-1)).toContain('already filed');
    expect(i.editFiles).toHaveLength(0);
  });

  it('removes the row when Discord rejects the screenshot', async () => {
    const slip = {
      id: 3,
      discord_user_id: 'u1',
      display_name: 'tjpta',
      platform: 'PrizePicks',
      result: 'win' as const,
      stake_micro: 10_000_000,
      payout_micro: 25_500_000,
      note: null,
      slip_hash: 'abc',
      image_mime: 'image/png',
      message_id: null,
      created_at: 1,
    };
    const controller = fakeController({ recordOutsideSlip: vi.fn(async () => ({ slip })) });
    const i = slipInteraction({ editThrows: true });
    await handleSlip(i, { restBase: 'x', betsChannelId: 'bets', controller, fetchImpl });
    expect(controller.undoOutsideSlip).toHaveBeenCalledWith('u1', 3);
    expect(i.edits.at(-1)).toContain('not recorded');
  });

  it('undo names the removed slip', async () => {
    const controller = fakeController({
      undoOutsideSlip: vi.fn(async () => ({
        id: 4,
        discord_user_id: 'u1',
        display_name: 'tjpta',
        platform: 'DraftKings',
        result: 'loss' as const,
        stake_micro: 50_000_000,
        payout_micro: 20_000_000,
        note: null,
        slip_hash: 'h',
        image_mime: 'image/png',
        message_id: 'm',
        created_at: 1,
      })),
    });
    const i = fakeInteraction({ options: { slip: '4' } });
    await handleSlipUndo(i, { restBase: 'x', controller });
    expect(controller.undoOutsideSlip).toHaveBeenCalledWith('u1', 4);
    expect(i.edits.at(-1)).toContain('DraftKings');
    expect(i.edits.at(-1)).toContain('loss');
    expect(i.edits.at(-1)).toContain('-$30.00');
  });

  it('posts the outside board without touching the Kalshi one', async () => {
    const controller = fakeController();
    const i = fakeInteraction();
    await handleOutside(i, { restBase: 'x', controller });
    expect(controller.postOutsideLeaderboardNow).toHaveBeenCalled();
    expect(controller.postLeaderboardNow).not.toHaveBeenCalled();
  });
});
