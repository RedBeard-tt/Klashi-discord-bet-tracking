/** Verifies Kalshi REST auth for every configured user: prints balance and recent fills. */
import { loadConfig } from '../src/config.js';
import { KalshiClient } from '../src/kalshi/client.js';

const cfg = loadConfig();

for (const user of cfg.users) {
  console.log(`\n=== ${user.name} (${cfg.kalshiEnv}) ===`);
  const client = new KalshiClient({
    restBase: cfg.kalshiRestBase,
    apiKeyId: user.apiKeyId,
    privateKeyPem: user.privateKeyPem,
  });

  const balance = await client.getBalance();
  console.log(`Balance: $${(balance.balance / 100).toFixed(2)}`);

  const fills = await client.getFills({ limit: 5 });
  console.log(`Recent fills: ${fills.fills.length}`);
  for (const f of fills.fills) {
    console.log(`  ${f.created_time ?? f.ts} ${f.action} ${f.count_fp} ${f.side ?? f.outcome_side} @ ${f.yes_price_dollars} on ${f.ticker}`);
  }

  const settlements = await client.getSettlements({ limit: 3 });
  console.log(`Recent settlements: ${settlements.settlements.length}`);
  for (const s of settlements.settlements) {
    console.log(`  ${s.settled_time} ${s.ticker} -> ${s.market_result} (revenue ${s.revenue}c)`);
  }
}
console.log('\nREST smoke OK');
