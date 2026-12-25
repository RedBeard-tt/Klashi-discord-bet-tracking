/**
 * Start the leaderboard over: delete every finished bet and stored settlement.
 * Open bets, fills, registered users, and cursors stay.
 *
 * It only prints the counts. `--apply` deletes, and that cannot be undone, so copy the
 * database file first.
 *
 *   railway ssh -- node dist/cli/reset-settled.js
 *   railway ssh -- node dist/cli/reset-settled.js --apply
 */
import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { BetTrackerDb } from '../db/index.js';

const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);
try {
  const { finished, open, settlements } = db.countBets();
  console.log(`${cfg.dbPath}: ${finished} finished bet(s), ${settlements} settlement(s), ${open} open bet(s)`);
  if (values.apply) {
    const deleted = db.resetSettled();
    console.log(`deleted ${deleted.bets} finished bet(s) and ${deleted.settlements} settlement(s); open bets were kept`);
  } else {
    console.log('Nothing was deleted. Add --apply to delete the finished bets and settlements.');
  }
} finally {
  db.close();
}
