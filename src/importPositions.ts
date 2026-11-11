import type { KalshiClient } from './kalshi/client.js';
import type { BetTrackerDb } from './db/index.js';
import type { MarketSide } from './kalshi/types.js';
import { parseCountToCc, parseDollarsToMicro, proportionalShare } from './money.js';
import { log } from './log.js';

/** A position that was turned into a tracked (synthetic) bet by an import pass. */
export interface ImportedBet {
  ticker: string;
  side: MarketSide;
  qtyCc: number;
  costMicro: number;
}

/**
 * Import a user's currently-open Kalshi positions as synthetic bets so positions
 * that predate tracking still receive WIN/LOSS posts at settlement.
 *
 * Overlap guard: for each ticker we only import the quantity that is NOT already
 * tracked. We sum the user's open quantity on that ticker+side and import only the
 * remainder (`|position| - trackedOpen`), skipping tickers already fully covered.
 * The remainder's cost is the proportional share of the position's market exposure.
 *
 * `position_fp` is signed: positive => YES held, negative => NO held.
 */
export async function importOpenPositions(
  client: Pick<KalshiClient, 'getAllMarketPositions'>,
  db: BetTrackerDb,
  userName: string,
): Promise<ImportedBet[]> {
  const positions = await client.getAllMarketPositions();
  const imported: ImportedBet[] = [];

  for (const pos of positions) {
    const positionCc = parseCountToCc(pos.position_fp); // signed
    if (positionCc === 0) continue;

    const side: MarketSide = positionCc > 0 ? 'yes' : 'no';
    const absCc = Math.abs(positionCc);
    const trackedOpen = db.getOpenQtyCc(userName, pos.ticker, side);
    const remainderCc = absCc - trackedOpen;
    const exposureMicro = parseDollarsToMicro(pos.market_exposure_dollars);
    const costMicro = proportionalShare(exposureMicro, remainderCc, absCc);
    const firstFillTsMs = positionTsMs(pos.last_updated_ts);

    if (remainderCc > 0) {
      const inserted = db.importPositionBet({
        userName,
        ticker: pos.ticker,
        side,
        qtyCc: remainderCc,
        costMicro,
        firstFillTsMs,
      });
      if (inserted) imported.push({ ticker: pos.ticker, side, qtyCc: remainderCc, costMicro });
    }
    // The exchange is net one side. Drop a stale import on the other side.
    db.voidOppositeImportBets(userName, pos.ticker, side);
  }

  if (imported.length > 0) {
    log.info('imported pre-existing open positions', { user: userName, count: imported.length });
  }
  return imported;
}

/**
 * Parse the position's last-updated timestamp to ms. Imported bets should sort as the
 * OLDEST bets (so later sells FIFO-close them first), so an unparseable value falls
 * back to 0 to guarantee it precedes any real fill.
 */
function positionTsMs(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}
