import { EventEmitter } from 'node:events';
import type { KalshiClient } from '../kalshi/client.js';
import type { BetRow, BetTrackerDb } from '../db/index.js';
import { runInBackground } from '../background.js';
import { userLog, type Log } from '../log.js';

/**
 * Settlement reconciler (DESIGN.md 5.3). Polls GET /portfolio/settlements from the
 * persisted cursor, grades open bets, and emits events. Never talks to Discord
 * directly - the orchestrator handles posting.
 *
 * Events:
 *  - 'betSettled' (bet: BetRow)               a bet reached a terminal state
 *  - 'passComplete' (info: { settledCount })  one polling pass finished
 */
export class Reconciler extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly log: Log;

  constructor(
    private readonly client: KalshiClient,
    private readonly db: BetTrackerDb,
    private readonly userName: string,
    private readonly intervalSec: number,
  ) {
    super();
    this.log = userLog(userName);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.intervalSec * 1000);
    this.poll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The REST client already retried with backoff, so a failed pass is logged and the next tick tries again. */
  private poll(): void {
    if (this.running) return; // never overlap passes
    this.running = true;
    runInBackground(
      'reconcile pass',
      async () => {
        try {
          await this.runOnce();
        } finally {
          this.running = false;
        }
      },
      { user: this.userName },
    );
  }

  /** One full polling pass. Idempotent: replays are no-ops via the settlements PK. */
  async runOnce(): Promise<number> {
    const cursor = this.db.getSettlementsCursorTs(this.userName);
    const settlements = await this.client.getAllSettlementsSince(cursor);
    let settledCount = 0;
    for (const s of settlements) {
      const res = this.db.applySettlement(s, this.userName);
      if (!res.inserted) continue;
      if (res.gradedBets.length === 0) {
        this.log.info('settlement with no open bets stored', { ticker: s.ticker, result: s.market_result });
        continue;
      }
      for (const bet of res.gradedBets) {
        settledCount++;
        this.log.info('bet settled', { orderId: bet.order_id, ticker: bet.market_ticker, status: bet.status });
        this.emit('betSettled', bet satisfies BetRow);
      }
    }
    this.emit('passComplete', { settledCount });
    return settledCount;
  }
}
