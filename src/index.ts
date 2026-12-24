import { loadConfig, type Config, type UserConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { BetTrackerDb, type BetRow } from './db/index.js';
import { KalshiClient } from './kalshi/client.js';
import { FillListener } from './kalshi/fillListener.js';
import { normalizeRestFill } from './kalshi/normalize.js';
import type { NormalizedFill } from './kalshi/types.js';
import { Classifier, parlayReadyToPost, parlayRetryDelayMs, type ClassifierClient, type MarketInfo } from './classify/index.js';
import { DiscordPoster } from './discord/poster.js';
import { importSummaryEmbed, newBetEmbed, opsAlertEmbed, settlementEmbed, userBetsEmbed } from './discord/embeds.js';
import { loadLegIcons, shouldLoadLegIcons, TEXT_LEG_ICONS, type LegIcons } from './discord/legIcons.js';
import {
  anyLegMark,
  isParlayLoss,
  legsFromStored,
  marksForStoredLegs,
  tickersMissingSettlement,
  withComponentSettlements,
  type LegMark,
} from './parlayLegs.js';
import { announceFeatureDeploy } from './releaseNote.js';
import { importOpenPositions, type ImportedBet } from './importPositions.js';
import { Reconciler } from './reconcile/index.js';
import { LeaderboardService } from './leaderboard.js';
import { UserManager, type ManagedPipeline } from './userManager.js';
import { skippedUsersAlert, startAllUsers, withoutRegisteredNameClashes, type UserStartTarget } from './startUsers.js';
import { clearRejectedKey, noteRuntimeRejection, partitionRejectedTargets, retireRejectedKey } from './rejectedKeys.js';
import { isKalshiAuthFailure } from './kalshi/authFailure.js';
import { TrackerBot, disambiguateName, type ListBetsInput, type ListBetsResult, type TrackerController } from './discord/bot.js';

const BACKFILL_OVERLAP_SEC = 300; // re-request 5 min of history; trade_id PK dedupes
// Coalesce burst fills of one order into a single post while keeping the
// fill -> Discord latency well under the 2s target.
const POST_DEBOUNCE_MS = 750;
const OPS_ALERT_DOWN_MS = 2 * 60_000;

/**
 * A settlement post is fired and forgotten, and an unhandled rejection exits the
 * process. One market lookup or one Discord reply that is not JSON must not take the
 * tracker down with it.
 */
function failedSettlementPost(bet: BetRow): (err: unknown) => void {
  return (err) =>
    log.error(`${bet.user_name}: settlement post failed for ${bet.market_ticker}`, {
      user: bet.user_name,
      orderId: bet.order_id,
      error: String(err),
    });
}

/** Callbacks the orchestrator hands each pipeline so events flow back to the App. */
interface PipelineDeps {
  db: BetTrackerDb;
  restBase: string;
  wsUrl: string;
  reconcileIntervalSec: number;
  handleFill(fill: NormalizedFill): boolean;
  /** Import pre-existing open positions on first run; posts a summary embed. */
  importPositions(userName: string, client: KalshiClient): Promise<void>;
  onSettled(bet: BetRow): void;
  onPassComplete(settledCount: number): void;
  onConnected(name: string, wasDownMs: number): void;
  onDisconnected(name: string, info: { code?: number; reason?: string }): void;
  /** Kalshi rejected this key after the pipeline was already running. */
  onAuthFailed(user: UserConfig): void;
}

/**
 * One user's live runtime: Kalshi client + WS fill listener + settlement reconciler,
 * plus startup/reconnect backfill. Start/stop are idempotent so the UserManager can
 * add and remove users at runtime.
 */
class UserPipeline implements ManagedPipeline {
  readonly name: string;
  readonly client: KalshiClient;
  private readonly listener: FillListener;
  private readonly reconciler: Reconciler;

  constructor(
    private readonly user: UserConfig,
    private readonly deps: PipelineDeps,
  ) {
    this.name = user.name;
    this.client = new KalshiClient({
      restBase: deps.restBase,
      apiKeyId: user.apiKeyId,
      privateKeyPem: user.privateKeyPem,
    });
    this.listener = new FillListener({
      wsUrl: deps.wsUrl,
      apiKeyId: user.apiKeyId,
      privateKeyPem: user.privateKeyPem,
      userName: user.name,
    });
    this.reconciler = new Reconciler(this.client, deps.db, user.name, deps.reconcileIntervalSec);
    this.wire();
  }

  get isConnected(): boolean {
    return this.listener.isConnected;
  }

  /** Exposed so the classifier can borrow any live client for public market metadata. */
  get metadataClient(): ClassifierClient {
    return this.client;
  }

  async start(): Promise<void> {
    const firstRun = this.initCursors();
    await this.backfill(); // recover anything missed while this user was not running
    if (firstRun) {
      // A brand-new user may already hold open positions; import them so they get
      // WIN/LOSS posts at settlement. Non-fatal: a failure must not block listening.
      try {
        await this.deps.importPositions(this.name, this.client);
      } catch (err) {
        log.error('position import on first run failed', { user: this.name, error: String(err) });
      }
    }
    this.listener.start();
    this.reconciler.start();
  }

  async stop(): Promise<void> {
    this.listener.stop();
    this.reconciler.stop();
  }

  private wire(): void {
    this.listener.on('fill', (fill: NormalizedFill) => this.deps.handleFill(fill));
    this.listener.on('connected', (info: { wasDownMs: number }) => {
      this.deps.onConnected(this.name, info.wasDownMs);
      void this.backfill().catch((err) => {
        if (isKalshiAuthFailure(err)) {
          this.deps.onAuthFailed(this.user);
          return;
        }
        log.error('backfill after reconnect failed', { user: this.name, error: String(err) });
      });
    });
    this.listener.on('error', (err: Error) => {
      if (isKalshiAuthFailure(err)) this.deps.onAuthFailed(this.user);
    });
    this.listener.on('disconnected', (info: { code?: number; reason?: string }) =>
      this.deps.onDisconnected(this.name, info),
    );
    this.reconciler.on('betSettled', (bet: BetRow) => this.deps.onSettled(bet));
    this.reconciler.on('passComplete', (info: { settledCount: number }) => this.deps.onPassComplete(info.settledCount));
  }

  /**
   * First run for a user: start tracking from now. Without this an empty cursor would
   * backfill and post the account's entire fill history. Per-user, so a newly added
   * account starts from now even when the DB already exists.
   */
  private initCursors(): boolean {
    if (this.deps.db.getMeta(`fills_cursor_ts_ms:${this.name}`) === undefined) {
      this.deps.db.setFillsCursorTsMs(this.name, Date.now());
      this.deps.db.setSettlementsCursorTs(this.name, Math.floor(Date.now() / 1000));
      log.info('first run for user: tracking bets from now on', { user: this.name });
      return true;
    }
    return false;
  }

  private async backfill(): Promise<void> {
    const cursorMs = this.deps.db.getFillsCursorTsMs(this.name);
    const minTs = Math.max(0, Math.floor(cursorMs / 1000) - BACKFILL_OVERLAP_SEC);
    const fills = await this.client.getAllFillsSince(minTs);
    let recovered = 0;
    for (const rest of fills) {
      const fill = normalizeRestFill(rest, this.name);
      if (this.deps.handleFill(fill)) recovered++;
    }
    if (recovered > 0) log.info('backfill recovered fills', { user: this.name, recovered, since: minTs });
  }
}

class App implements TrackerController {
  private readonly db: BetTrackerDb;
  private readonly classifier: Classifier;
  private readonly poster: DiscordPoster;
  private readonly leaderboard: LeaderboardService;
  private readonly manager: UserManager<UserPipeline>;
  private readonly bot: TrackerBot | null;
  private readonly envUserNames: Set<string>;
  private readonly postTimers = new Map<string, NodeJS.Timeout>();
  /** How many times a parlay post has already waited for legs. */
  private readonly parlayAttempts = new Map<string, number>();
  private readonly backfilledOrders = new Set<string>();
  /** Marks for the legs of a lost parlay. Text until the images load at startup. */
  private legIcons: LegIcons = TEXT_LEG_ICONS;
  /** Accounts whose Kalshi key was rejected. They are not started, so one bad key cannot take the process down. */
  private readonly rejectedUsers = new Map<string, 'env' | 'registered'>();

  constructor(private readonly cfg: Config) {
    this.db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
    // Rewrite any pre-encryption plaintext PEMs still on the volume (idempotent).
    this.db.encryptLegacyPlaintextKeys();
    this.poster = new DiscordPoster({
      botToken: cfg.discordBotToken,
      channelId: cfg.discordChannelId,
      apiBase: cfg.discordApiBase,
      postingEnabled: cfg.discordPostingEnabled,
      getPausedUntil: () => Number(this.db.getMeta('discord_paused_until_ms') ?? 0),
      setPausedUntil: (untilMs) => this.db.setMeta('discord_paused_until_ms', String(untilMs)),
    });
    this.leaderboard = new LeaderboardService(this.db, this.poster);
    this.envUserNames = new Set(cfg.users.map((u) => u.name));

    this.manager = new UserManager<UserPipeline>(
      (user) =>
        new UserPipeline(user, {
          db: this.db,
          restBase: cfg.kalshiRestBase,
          wsUrl: cfg.kalshiWsUrl,
          reconcileIntervalSec: cfg.reconcileIntervalSec,
          handleFill: (fill) => this.handleFill(fill),
          importPositions: (userName, client) => this.importAndAnnounce(userName, client).then(() => undefined),
          onSettled: (bet) => void this.postSettlement(bet).catch(failedSettlementPost(bet)),
          onPassComplete: (count) => {
            if (count > 0) this.leaderboard.requestPost();
          },
          onConnected: (name, wasDownMs) => this.onUserConnected(name, wasDownMs),
          onDisconnected: (name, info) =>
            log.warn('listener disconnected', { user: name, code: info.code, reason: info.reason }),
          onAuthFailed: (user) => this.onUserAuthFailed(user),
        }),
    );

    // Market metadata endpoints are public but sent over an authenticated client;
    // borrow whichever user pipeline is live. With zero users this throws and
    // classifyMarket falls back to ticker-only titles.
    const metadataClient: ClassifierClient = {
      getMarket: (ticker) => this.requireMetadataClient().getMarket(ticker),
      getEvent: (eventTicker) => this.requireMetadataClient().getEvent(eventTicker),
      getSeries: (seriesTicker) => this.requireMetadataClient().getSeries(seriesTicker),
    };
    this.classifier = new Classifier(metadataClient, this.db);

    this.bot = cfg.discordGatewayEnabled
      ? new TrackerBot({
          botToken: cfg.discordBotToken,
          guildId: cfg.discordGuildId,
          deps: { restBase: cfg.kalshiRestBase, controller: this },
        })
      : null;
  }

  private requireMetadataClient(): KalshiClient {
    const pipeline = this.manager.list()[0];
    if (!pipeline) throw new Error('no authenticated Kalshi client available for market metadata');
    return pipeline.client;
  }

  async start(): Promise<void> {
    // A crash mid-post leaves result_posted_at = 0. Clear it before any reconciler runs.
    this.db.releaseResultPostClaims();
    log.info('bet tracker starting', {
      env: this.cfg.kalshiEnv,
      db: this.cfg.dbPath,
      envUsers: [...this.envUserNames],
      gateway: this.cfg.discordGatewayEnabled,
    });

    // After the poster exists, before any Kalshi backfill, so a feature deploy
    // is not buried under recovered fills and a crash restart of the same SHA
    // does not post again.
    await announceFeatureDeploy({
      env: process.env,
      releaseNotePath: this.cfg.releaseNotePath,
      getMeta: (key) => this.db.getMeta(key),
      setMeta: (key, value) => this.db.setMeta(key, value),
      post: (message) => this.poster.post(message),
    });

    // Before any Kalshi pipeline, so the first loss card already has the images.
    const pausedUntilMs = Number(this.db.getMeta('discord_paused_until_ms') ?? 0);
    if (shouldLoadLegIcons(this.cfg.discordPostingEnabled, pausedUntilMs, Date.now())) {
      this.legIcons = await loadLegIcons({ botToken: this.cfg.discordBotToken, apiBase: this.cfg.discordApiBase });
    } else {
      log.info('parlay leg images skipped: discord posting is off or paused', { pausedUntilMs });
    }

    // Discord gateway first so slash commands work even while Kalshi backfill posts.
    if (this.bot) await this.bot.start();

    const targets: UserStartTarget[] = [
      ...this.cfg.users.map((user) => ({ ...user, source: 'env' as const })),
      ...this.db.getRegisteredUsers().map((r) => ({
        name: r.name,
        source: 'registered' as const,
        apiKeyId: r.api_key_id,
        privateKeyPem: r.private_key_pem,
      })),
    ];
    const { start: named, clashes } = withoutRegisteredNameClashes(targets);
    for (const clash of clashes) {
      log.error(
        `${clash.name}: a Discord registration uses the same name as a USER_<n> account, so the Discord key is not started`,
        { user: clash.name },
      );
    }
    // An account whose key was already announced as dead is not tried again; retrying it
    // every restart is what used to repost the notice.
    const { start, skipped: alreadyRejected } = partitionRejectedTargets(named, this.db);
    for (const target of alreadyRejected) {
      this.rejectedUsers.set(target.name, target.source);
      log.warn(`${target.name}: Kalshi key was rejected earlier and has not been replaced; account stays paused`, {
        user: target.name,
        source: target.source,
      });
    }

    // A 401 used to exit the process and Railway would restart it into the same rejection.
    // Skip those accounts instead. Any other error still aborts so a real outage is retried.
    const failures = await startAllUsers(start, async (user) => {
      await this.manager.start(user);
    });
    const skipped = failures.filter((f) => f.credential);
    const fatal = failures.filter((f) => !f.credential);
    for (const failure of skipped) {
      this.rejectedUsers.set(failure.name, failure.source);
      log.error(failure.message);
      retireRejectedKey(failure, this.db);
    }
    // A replaced key that works again is forgotten, so a later rejection is announced.
    for (const name of this.manager.names()) clearRejectedKey(name, this.db);
    if (skipped.length > 0) {
      void this.poster.post(opsAlertEmbed(skippedUsersAlert(skipped))).catch((err) =>
        log.error('rejected-key alert failed', { error: String(err) }),
      );
    }
    if (fatal.length > 0) {
      throw new Error(fatal.map((f) => f.message).join('; '));
    }

    this.sweepUnpostedBets(); // recover posts lost to a crash between insert and post
    this.sweepUnpostedResults();
    log.info('startup complete', {
      users: this.manager.names(),
      skipped: [...this.rejectedUsers.keys()],
    });
  }

  private onUserConnected(name: string, wasDownMs: number): void {
    log.info('listening for fills', { user: name, wasDownMs });
    if (wasDownMs > OPS_ALERT_DOWN_MS) {
      void this.poster
        .post(
          opsAlertEmbed(
            `${name}: reconnected to Kalshi after ${Math.round(wasDownMs / 60_000)} min offline. ` +
              'Any fills from the gap are being backfilled now.',
          ),
        )
        .catch((err) => log.error('reconnect alert failed', { user: name, error: String(err) }));
    }
  }

  /**
   * A crash after a bet row was written but before Discord accepted the post leaves
   * posted_at NULL with no pending timer; pick those up at startup. Recent bets are
   * excluded because their normal debounce timers are (re)scheduled by backfill.
   */
  private sweepUnpostedBets(): void {
    for (const bet of this.db.getUnpostedBetsOlderThan(60_000)) {
      this.backfilledOrders.add(bet.order_id);
      this.schedulePost(bet.order_id);
    }
  }

  /** Terminal bets whose win/loss message never landed. History was stamped at migration. */
  private sweepUnpostedResults(): void {
    for (const bet of this.db.getUnpostedResults()) {
      void this.postSettlement(bet).catch(failedSettlementPost(bet));
    }
  }

  private onUserAuthFailed(user: UserConfig): void {
    const source = this.envUserNames.has(user.name) ? 'env' : 'registered';
    const fresh = noteRuntimeRejection(user.name, source, user.apiKeyId, this.rejectedUsers, this.db);
    void this.manager.stop(user.name).catch((err) =>
      log.error('stop after rejected key failed', { user: user.name, error: String(err) }),
    );
    if (!fresh) return;
    log.error(`${user.name}: Kalshi rejected the API key while the tracker was running; account is paused`, {
      user: user.name,
      source,
    });
    void this.poster.post(opsAlertEmbed(skippedUsersAlert([{ name: user.name, source }]))).catch((err) =>
      log.error('rejected-key alert failed', { user: user.name, error: String(err) }),
    );
  }

  /** Full fill pipeline: persist -> aggregate bet -> schedule Discord post. */
  private handleFill(fill: NormalizedFill): boolean {
    let result;
    try {
      result = this.db.processFill(fill);
    } catch (err) {
      // A malformed fill must not kill the listener; it stays recoverable via backfill.
      log.error('fill processing failed', { user: fill.userName, tradeId: fill.tradeId, error: String(err) });
      return false;
    }
    if (!result.inserted) return false;
    log.info('fill processed', {
      user: fill.userName,
      tradeId: fill.tradeId,
      action: fill.action,
      ticker: fill.marketTicker,
      source: fill.source,
    });

    if (result.bet) {
      if (fill.source === 'backfill') this.backfilledOrders.add(result.bet.order_id);
      // A parlay already waiting on legs keeps that timer. Pulling it forward
      // would burn the retry budget on a burst of fills.
      if (!this.parlayAttempts.has(result.bet.order_id)) this.schedulePost(result.bet.order_id);
    }
    // Bets fully closed by an early sell get their result posted right away
    for (const closed of result.closedBets) void this.postSettlement(closed).catch(failedSettlementPost(closed));
    if (result.closedBets.length > 0) this.leaderboard.requestPost();
    return true;
  }

  /** Debounced per-order posting so multi-fill orders produce one message. */
  private schedulePost(orderId: string, delayMs = POST_DEBOUNCE_MS): void {
    const existing = this.postTimers.get(orderId);
    if (existing) clearTimeout(existing);
    this.postTimers.set(
      orderId,
      setTimeout(() => {
        this.postTimers.delete(orderId);
        void this.postNewBet(orderId).catch((err) =>
          log.error('new bet post failed', { orderId, error: String(err) }),
        );
      }, delayMs),
    );
  }

  private async postNewBet(orderId: string): Promise<void> {
    const bet = this.db.getBet(orderId);
    if (!bet || bet.posted_at !== null) return;
    const market = await this.classifier.classifyMarket(bet.market_ticker);
    if (!parlayReadyToPost(market)) {
      const attempt = this.parlayAttempts.get(orderId) ?? 0;
      const delay = parlayRetryDelayMs(attempt, bet.first_fill_ts_ms, Date.now());
      if (delay != null) {
        this.parlayAttempts.set(orderId, attempt + 1);
        log.info(`${bet.user_name}: parlay legs not ready, posting later`, {
          user: bet.user_name,
          orderId,
          ticker: bet.market_ticker,
          delay,
        });
        this.schedulePost(orderId, delay);
        return;
      }
      this.classifier.settle(market);
    }
    this.parlayAttempts.delete(orderId);
    const backfilled = this.backfilledOrders.delete(orderId);
    const id = await this.poster.post(newBetEmbed(bet, market, { backfilled }));
    if (id !== null) {
      this.db.markBetPosted(orderId);
      log.info('new bet posted', { user: bet.user_name, orderId, messageId: id });
    }
  }

  private async postSettlement(bet: BetRow): Promise<void> {
    if (!this.db.claimResultPost(bet.order_id)) return;
    try {
      const market = await this.classifier.classifyMarket(bet.market_ticker);
      const marks = await this.parlayLossMarks(bet, market);
      const id = await this.poster.post(settlementEmbed(bet, market, marks, this.legIcons));
      if (id === null) {
        this.db.releaseResultPost(bet.order_id);
        log.error('settlement post was not accepted', { user: bet.user_name, orderId: bet.order_id });
        return;
      }
      this.db.markResultPosted(bet.order_id);
    } catch (err) {
      this.db.releaseResultPost(bet.order_id);
      throw err;
    }
  }

  /**
   * Fresh GET of the parlay ticker so a settled loss can mark each pick.
   * Live combo payloads omit each leg's settlement value, so a missing value
   * is filled from the component markets. A failed read is logged and the
   * unmarked card still posts. Nothing is written back to the market cache.
   */
  private async parlayLossMarks(bet: BetRow, market: MarketInfo): Promise<Array<LegMark | null> | undefined> {
    if (!isParlayLoss(bet, market)) return undefined;
    const pipeline = this.manager.get(bet.user_name);
    if (!pipeline) {
      log.error(`${bet.user_name}: parlay leg results skipped, no live Kalshi client for ${bet.market_ticker}`, {
        user: bet.user_name,
        orderId: bet.order_id,
      });
      return undefined;
    }
    try {
      const { market: fresh } = await pipeline.client.getMarket(bet.market_ticker);
      let legs = fresh.mve_selected_legs?.length ? fresh.mve_selected_legs : legsFromStored(market.comboLegs);
      const missing = tickersMissingSettlement(market.comboLegs, legs);
      if (missing.length > 0) {
        try {
          const components = await pipeline.client.getMarketsByTickers(missing);
          legs = withComponentSettlements(legs, components);
        } catch (err) {
          log.error(`${bet.user_name}: parlay leg component results failed for ${bet.market_ticker}`, {
            user: bet.user_name,
            orderId: bet.order_id,
            error: String(err),
          });
        }
      }
      const marks = marksForStoredLegs(market.comboLegs, legs);
      return anyLegMark(marks) ? marks : undefined;
    } catch (err) {
      log.error(`${bet.user_name}: parlay leg results failed for ${bet.market_ticker}`, {
        user: bet.user_name,
        orderId: bet.order_id,
        error: String(err),
      });
      return undefined;
    }
  }

  /**
   * Import a user's pre-existing open positions and, if any were imported, post one
   * summary embed. Shared by first-run init and the on-demand `/sync` path.
   */
  private async importAndAnnounce(userName: string, client: KalshiClient): Promise<ImportedBet[]> {
    const imported = await importOpenPositions(client, this.db, userName);
    if (imported.length === 0) return imported;

    const marketInfoByTicker = new Map<string, MarketInfo>();
    for (const b of imported) {
      marketInfoByTicker.set(b.ticker, await this.classifier.classifyMarket(b.ticker));
    }
    await this.poster.post(importSummaryEmbed(userName, imported, marketInfoByTicker));
    log.info('posted imported-bets summary', { user: userName, count: imported.length });
    return imported;
  }

  /** On-demand import for an already-tracked user. Returns how many bets were imported. */
  async syncUser(userName: string): Promise<number> {
    const pipeline = this.manager.get(userName);
    if (!pipeline) throw new Error(`no active pipeline for user ${userName}`);
    const imported = await this.importAndAnnounce(userName, pipeline.client);
    return imported.length;
  }

  // ---------- TrackerController (Discord bot callbacks) ----------

  private usedNames(): Set<string> {
    const names = new Set<string>(this.envUserNames);
    for (const r of this.db.getRegisteredUsers()) names.add(r.name);
    return names;
  }

  async register(input: {
    discordUserId: string;
    desiredName: string;
    apiKeyId: string;
    privateKeyPem: string;
  }): Promise<string> {
    const existing = this.db.getRegisteredUserByDiscordId(input.discordUserId);
    // Re-registration keeps the established name (and its leaderboard history);
    // a brand-new user gets a name disambiguated against all taken names.
    const name = existing ? existing.name : disambiguateName(input.desiredName, this.usedNames());

    this.db.upsertRegisteredUser({
      discord_user_id: input.discordUserId,
      name,
      api_key_id: input.apiKeyId,
      private_key_pem: input.privateKeyPem,
      registered_at: Date.now(),
    });
    await this.manager.start({ name, apiKeyId: input.apiKeyId, privateKeyPem: input.privateKeyPem });
    this.rejectedUsers.delete(name);
    clearRejectedKey(name, this.db);
    log.info('user registered via discord', { user: name, replaced: Boolean(existing) });
    // Always surface any currently-open positions to the whole channel on registration.
    // Idempotent (deterministic import id + overlap guard), so this never double-posts
    // when the pipeline's first-run init already imported. Non-fatal: an import hiccup
    // must not fail the registration itself.
    try {
      await this.syncUser(name);
    } catch (err) {
      log.error('active-bet import on registration failed', { user: name, error: String(err) });
    }
    return name;
  }

  async sync(discordUserId: string): Promise<{ name: string; imported: number } | null> {
    const existing = this.db.getRegisteredUserByDiscordId(discordUserId);
    if (!existing) return null; // restrict on-demand sync to registered users
    const imported = await this.syncUser(existing.name);
    return { name: existing.name, imported };
  }

  async unregister(discordUserId: string): Promise<string | null> {
    const existing = this.db.getRegisteredUserByDiscordId(discordUserId);
    if (!existing) return null;
    this.db.deleteRegisteredUser(discordUserId); // drops the stored key; keeps bets
    this.rejectedUsers.delete(existing.name);
    clearRejectedKey(existing.name, this.db);
    await this.manager.stop(existing.name);
    log.info('user unregistered via discord', { user: existing.name });
    return existing.name;
  }

  statusList(): { name: string; source: 'env' | 'registered'; connected: boolean; keyRejected?: boolean }[] {
    const live = this.manager.list().map((p) => ({
      name: p.name,
      source: this.envUserNames.has(p.name) ? ('env' as const) : ('registered' as const),
      connected: p.isConnected,
    }));
    const paused = [...this.rejectedUsers.entries()]
      .filter(([name]) => !this.manager.has(name))
      .map(([name, source]) => ({ name, source, connected: false, keyRejected: true as const }));
    return [...live, ...paused];
  }

  /** All display names that could have tracked bets: env + registered + tracked + historical. */
  private knownBetNames(): Set<string> {
    const names = new Set<string>(this.envUserNames);
    for (const r of this.db.getRegisteredUsers()) names.add(r.name);
    for (const p of this.manager.list()) names.add(p.name);
    for (const n of this.db.getDistinctBetUserNames()) names.add(n);
    return names;
  }

  /**
   * Resolve the /bets target: an explicit (case-insensitive) name, else the caller's
   * registered name. Returns a guidance/not-found error string for the bot to relay.
   */
  private resolveBetUserName(input: ListBetsInput): { name: string } | { error: string } {
    if (input.name) {
      const known = this.knownBetNames();
      const match = [...known].find((n) => n.toLowerCase() === input.name!.toLowerCase());
      if (!match) {
        const hint = known.size > 0 && known.size <= 10 ? ` Known names: ${[...known].join(', ')}.` : '';
        return { error: `No tracked bets found for ${input.name}.${hint}` };
      }
      return { name: match };
    }
    const registered = this.db.getRegisteredUserByDiscordId(input.discordUserId);
    if (registered) return { name: registered.name };
    return { error: 'Pass a name (e.g. `/bets user:Alice`) or use `/register` to link your Kalshi account.' };
  }

  async listBets(input: ListBetsInput): Promise<ListBetsResult> {
    const resolved = this.resolveBetUserName(input);
    if ('error' in resolved) return resolved;
    const { name } = resolved;

    const bets = this.db.getBetsForUser(name);
    if (bets.length === 0) return { name, empty: true };

    const marketInfoByTicker = new Map<string, MarketInfo>();
    for (const b of bets) {
      if (!marketInfoByTicker.has(b.market_ticker)) {
        marketInfoByTicker.set(b.market_ticker, await this.classifier.classifyMarket(b.market_ticker));
      }
    }
    return { name, embed: userBetsEmbed(name, bets, marketInfoByTicker, this.db.getSettledTotals(name)) };
  }

  async postLeaderboardNow(): Promise<void> {
    await this.leaderboard.postNow();
  }

  async announce(text: string): Promise<void> {
    await this.poster.post(opsAlertEmbed(text));
  }

  async stop(): Promise<void> {
    log.info('shutting down');
    await this.manager.stopAll();
    this.leaderboard.stop();
    for (const t of this.postTimers.values()) clearTimeout(t);
    this.postTimers.clear();
    this.parlayAttempts.clear();
    if (this.bot) await this.bot.stop();
    await this.poster.flush();
    this.db.close();
    log.info('shutdown complete');
  }
}

// ---- entrypoint (crash-only: unrecoverable errors exit; the platform restarts) ----

let cfg: Config;
try {
  cfg = loadConfig();
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
}
setLogLevel(cfg.logLevel);

const app = new App(cfg);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('signal received', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await app.stop();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  log.error('uncaught exception, exiting for restart', { error: String(err), stack: err.stack });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection, exiting for restart', { reason: String(reason) });
  process.exit(1);
});

try {
  await app.start();
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  log.error(`startup failed: ${detail}`);
  process.exit(1);
}
