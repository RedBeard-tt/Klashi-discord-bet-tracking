/**
 * Debug probe: dumps the raw /portfolio/positions response for every tracked user
 * (env-configured and Discord-registered) plus any already-imported bets in the DB.
 * Never prints keys.
 */
import { loadConfig } from '../src/config.js';
import { KalshiClient } from '../src/kalshi/client.js';
import { BetTrackerDb } from '../src/db/index.js';

const cfg = loadConfig();
const db = new BetTrackerDb(cfg.dbPath, cfg.encryptionKey);

const users: { name: string; apiKeyId: string; privateKeyPem: string }[] = [
  ...cfg.users.map((u) => ({ name: u.name, apiKeyId: u.apiKeyId, privateKeyPem: u.privateKeyPem })),
  ...db.getRegisteredUsers().map((r) => ({
    name: r.name,
    apiKeyId: r.api_key_id,
    privateKeyPem: r.private_key_pem,
  })),
];

console.log(`users found: ${users.map((u) => u.name).join(', ') || '(none)'}`);

for (const user of users) {
  console.log(`\n=== ${user.name} (${cfg.kalshiEnv}) ===`);
  const client = new KalshiClient({
    restBase: cfg.kalshiRestBase,
    apiKeyId: user.apiKeyId,
    privateKeyPem: user.privateKeyPem,
  });

  const withFilter = await client.getPositions({ count_filter: 'position' });
  console.log(`with count_filter=position: ${withFilter.market_positions?.length ?? 'MISSING'} market_positions`);
  console.log(JSON.stringify(withFilter, null, 2));

  const noFilter = await client.getPositions({});
  console.log(`\nwithout count_filter: ${noFilter.market_positions?.length ?? 'MISSING'} market_positions`);
  if ((noFilter.market_positions?.length ?? 0) !== (withFilter.market_positions?.length ?? 0)) {
    console.log(JSON.stringify(noFilter, null, 2));
  }
}

console.log('\n--- imported bets already in DB ---');
const rows = db.db
  .prepare(`SELECT order_id, user_name, market_ticker, side, qty_cc, open_qty_cc, cost_micro, status FROM bets WHERE order_id LIKE 'import:%'`)
  .all();
console.log(JSON.stringify(rows, null, 2));

console.log('\n--- all open bets in DB ---');
const open = db.db
  .prepare(`SELECT order_id, user_name, market_ticker, side, open_qty_cc, status FROM bets WHERE status = 'open'`)
  .all();
console.log(JSON.stringify(open, null, 2));
