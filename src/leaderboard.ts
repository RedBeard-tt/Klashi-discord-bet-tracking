import type { BetTrackerDb, LeaderboardRow } from './db/index.js';
import type { DiscordPoster } from './discord/poster.js';
import { leaderboardEmbed } from './discord/embeds.js';
import { runInBackground } from './background.js';
import { log } from './log.js';

export function computeLeaderboard(db: BetTrackerDb): LeaderboardRow[] {
  return db.leaderboard();
}

export interface LeaderboardServiceOptions {
  /** Wait this long after the last settlement before posting one combined update. */
  debounceMs?: number;
}

/**
 * Posts leaderboard updates. `requestPost()` is debounced so a reconcile pass that
 * settles N bets produces exactly one leaderboard message; `postNow()` is immediate
 * (used by the CLI).
 */
export class LeaderboardService {
  private readonly debounceMs: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: BetTrackerDb,
    private readonly poster: DiscordPoster,
    opts: LeaderboardServiceOptions = {},
  ) {
    this.debounceMs = opts.debounceMs ?? 3000;
  }

  requestPost(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      runInBackground('leaderboard post', () => this.postNow());
    }, this.debounceMs);
  }

  async postNow(): Promise<string | null> {
    const rows = computeLeaderboard(this.db);
    const id = await this.poster.post(leaderboardEmbed(rows));
    log.info('leaderboard posted', { messageId: id, users: rows.length });
    return id;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
