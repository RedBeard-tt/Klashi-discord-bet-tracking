/** Verifies the WebSocket fill subscription with real credentials for every user. Ctrl+C to exit. */
import { loadConfig } from '../src/config.js';
import { FillListener } from '../src/kalshi/fillListener.js';

const cfg = loadConfig();
const listeners: FillListener[] = [];

for (const user of cfg.users) {
  const listener = new FillListener({
    wsUrl: cfg.kalshiWsUrl,
    apiKeyId: user.apiKeyId,
    privateKeyPem: user.privateKeyPem,
    userName: user.name,
  });

  listener.on('connected', () =>
    console.log(`[${user.name}] subscribed to fill channel - place a small order to see a fill event`),
  );
  listener.on('fill', (f) => console.log(`[${user.name}] FILL:`, JSON.stringify(f, null, 2)));
  listener.on('disconnected', (info) => console.log(`[${user.name}] disconnected`, info));
  listener.on('error', (err) => console.log(`[${user.name}] listener error (non-fatal):`, String(err)));

  listener.start();
  listeners.push(listener);
}

process.on('SIGINT', () => {
  for (const l of listeners) l.stop();
  process.exit(0);
});
