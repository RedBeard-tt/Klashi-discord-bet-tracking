# Verification Record

Date: 2026-07-07. Environment: Windows 11, Node v22.21.0, npm 10.9.4.

## Test suite

`npm run build` clean; `npx vitest run`: **10 files, 68 tests, all passing**, covering:

| Area | Coverage |
|---|---|
| RSA-PSS signer | signature verified against public key; query stripping; method casing; header trio |
| REST client | pagination to empty cursor; 429 with Retry-After; 5xx backoff then KalshiApiError; no retry on 4xx |
| Money math | 6-decimal fixed-point dollar strings, 2-decimal counts, cents conversion, proportional-share telescoping |
| Fill listener | mock WS server: handshake auth headers asserted, subscribe ack, fill normalization (YES and NO pricing), trade_id dedupe, forced-disconnect reconnect + resubscribe, silence-watchdog reconnect |
| DB / grading | idempotent double-insert (1 row), multi-fill order aggregation, cursor monotonicity, buy-hold-settle win and loss with fee deduction, duplicate settlement no-op, unknown-ticker settlement stored unposted, full early close, partial close + settlement combination, FIFO across multiple orders, orphan sells, scalar settlements (both sides), zero-pnl void, leaderboard aggregation, settlement cursor overlap |
| Discord | embed content and 256/6000-char limits, 40-sport leaderboard truncated to 25 fields, non-sports filtering, empty board, queue serialization, 429 retry_after, hard-4xx no-retry with queue survival |
| Reconciler | win/loss emission, replay idempotency across passes, early-close immunity to later settlement, multi-order grading, passComplete counts |
| Leaderboard | settlement-burst debounce -> exactly one post; seeded-data CLI path |

## End-to-end (real app binary against mock services)

`test/e2e.test.ts` spawns the actual `node dist/index.js` with env pointed at local
mock Kalshi REST, mock Kalshi WebSocket, and mock Discord servers:

1. **Startup backfill**: a pre-existing REST fill was recovered, classified
   (Football via series tags), and posted with the "(backfilled)" marker.
2. **Live latency**: a fill pushed over the WebSocket produced a Discord post in
   **under 2 seconds** (measured send-to-POST; assertion `< 2000ms` passed).
3. **Settlement flow**: a settlement graded the open bet to `settled_win`
   (net +$2.43 after fees), posted the WIN embed, and produced **exactly one**
   debounced leaderboard post showing Football 1W.

## Review checklist (integration audit)

- **Fill dedupe under reconnect races**: `fills.trade_id` PK with `INSERT OR IGNORE`
  inside the same transaction as all mutations; better-sqlite3 is synchronous, so a
  WS fill and an overlapping backfill of the same trade cannot interleave. Verified
  by test (duplicate replay leaves 1 row, no bet mutation).
- **Backfill overlap off-by-ones**: cursor is ms; backfill requests `min_ts` seconds
  with a 300 s overlap window, so boundary rounding cannot skip a fill. First-run
  guard initializes cursors to "now" so an empty DB does not post historical fills.
- **Settlement vs multiple orders**: one settlement grades every open bet on the
  ticker (test: YES order wins while NO order loses on the same settlement).
- **Early closes**: graded from sell fills FIFO; later settlements skip them
  (status no longer 'open') - verified by test.
- **Classifier fallback**: unresolvable metadata returns uncached `Other Sports`
  (posts anyway, retries next fill); unmapped sports series -> `Other Sports`;
  non-sports -> recorded, not posted (unless POST_ALL_BETS).
- **Fixed-point audit**: every monetary field enters as a string and is parsed
  digit-wise to integer micro-dollars (`parseDollarsToMicro`) or centi-contracts
  (`parseCountToCc`); `revenue`/`value` cents convert by exact integer multiply;
  no `parseFloat`/`Number()` on money anywhere (checked by grep); floats appear only
  at display formatting.
- **Discord queue under bursts**: single serialized queue, 1.1 s pacing, body
  `retry_after` honored; settlement bursts produce N result posts + 1 leaderboard.
- **Secrets hygiene**: bot token lives only in the Authorization header; PEM only in
  the signer; neither is ever passed to the logger (checked by grep for log sites).
- **Crash recovery**: bets written but unposted at crash are swept at startup
  (posted with backfilled marker); cursors advance transactionally with the event
  that moved them.

## Not verified here (requires your accounts) - runbook in docs/DEPLOY.md

1. `npm run smoke:rest` / `npm run smoke:ws` / `npm run smoke:discord` with real
   credentials (Kalshi demo env recommended first: `KALSHI_ENV=demo`).
2. Docker image build (Docker is not installed on this machine) - the Dockerfile
   follows the standard two-stage node:22-slim pattern and `npm ci` reproducibility.
3. Railway deploy + volume persistence + a real small-stakes fill posting in <2 s.
