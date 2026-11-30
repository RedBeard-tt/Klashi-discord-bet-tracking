# Bet Tracker — System Design

Small-group worker (2-6 users) that listens to each user's Kalshi order fills, posts
every new bet to Discord, reconciles settlements, and maintains a per-user win/loss
leaderboard. Each configured user gets its own Kalshi client, WS fill listener, and
settlement reconciler; the SQLite DB, Discord poster, metadata classifier, and
leaderboard are shared. Market metadata (title/event/series) is still resolved, but
posting is unconditional (no sport gating).

Authoritative for: module boundaries, SQLite schema, bet lifecycle, grading rules,
money representation, idempotency/backfill rules. All implementation tasks conform to
this document.

## 1. Runtime topology

Single Node.js 22 + TypeScript process (crash-only: unrecoverable errors exit the
process; the platform restarts it). Deployed as a Docker container on Railway with a
persistent volume mounted at `data/` holding `data/bets.db` (SQLite, WAL mode).

```mermaid
flowchart LR
    KWS[Kalshi WS fill channel] --> FL[fillListener]
    KREST[Kalshi REST] --> BF[backfill]
    KREST --> CLS[classifier]
    KREST --> REC[reconciler]
    FL --> PIPE[fill pipeline]
    BF --> PIPE
    PIPE --> DB[(SQLite)]
    PIPE --> CLS
    CLS --> DISC[discord poster]
    REC --> DB
    REC --> DISC
    DB --> LDB[leaderboard]
    LDB --> DISC
```

## 2. Environments and endpoints

| Env (`KALSHI_ENV`) | REST base | WebSocket |
|---|---|---|
| `prod` | `https://external-api.kalshi.com/trade-api/v2` | `wss://external-api-ws.kalshi.com/trade-api/ws/v2` |
| `demo` | `https://external-api.demo.kalshi.co/trade-api/v2` | `wss://external-api-ws.demo.kalshi.co/trade-api/ws/v2` |

Auth (REST and WS handshake): headers `KALSHI-ACCESS-KEY`, `KALSHI-ACCESS-SIGNATURE`,
`KALSHI-ACCESS-TIMESTAMP`. Signature = base64(RSA-PSS-SHA256(salt=digest length) over
`timestamp_ms + METHOD + path-without-query`), where path includes the `/trade-api/v2`
(REST) or `/trade-api/ws/v2` (WS) prefix.

## 3. Money and quantity representation

Kalshi mixes fixed-point dollar strings (up to 6 decimals: `yes_price_dollars`,
`fee_cost`, `*_total_cost_dollars`), fixed-point contract counts (2 decimals:
`count_fp`), and integer cents (`revenue`, scalar `value`). **Floats are forbidden for
money and quantity.** Internal representation:

- **Money: integer micro-dollars** (`_micro` suffix). $1.00 = 1_000_000. Parse
  fixed-point dollar strings digit-wise (`parseDollarsToMicro`); convert cents by
  `cents * 10_000`. Exact for all Kalshi precisions.
- **Quantity: integer centi-contracts** (`_cc` suffix). 1 contract = 100 cc. Parse
  `count_fp` digit-wise (`parseCountToCc`).
- Payout of one winning contract = $1 = 1_000_000 micro. Value per cc = 10_000 micro.
- Formatting back to display strings happens only at the Discord/logging boundary.

Bounds: all values fit comfortably in JS safe integers (2^53); no BigInt needed.

## 4. SQLite schema

Migrations are ordered SQL files in `src/db/migrations/`, applied at startup inside a
transaction; applied names recorded in `schema_migrations`.

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- cursor keys are namespaced per user:
--   'fills_cursor_ts_ms:<userName>'    (last processed fill ts_ms for that user),
--   'settlements_cursor_ts:<userName>' (unix seconds for min_ts param for that user)
--   'rejected_key_id:<userName>'       (api key id Kalshi rejected; suppresses a repeat notice)

CREATE TABLE fills (
  trade_id      TEXT PRIMARY KEY,          -- idempotency key
  user_name     TEXT NOT NULL,             -- owning user (migration 002)
  order_id      TEXT NOT NULL,
  market_ticker TEXT NOT NULL,
  action        TEXT NOT NULL CHECK (action IN ('buy','sell')),
  side          TEXT NOT NULL CHECK (side IN ('yes','no')),  -- purchased/sold side
  count_cc      INTEGER NOT NULL,
  yes_price_micro INTEGER NOT NULL,        -- YES price in micro-dollars
  side_price_micro INTEGER NOT NULL,       -- price of `side` (no => 1e6 - yes)
  fee_micro     INTEGER NOT NULL,
  ts_ms         INTEGER NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('ws','backfill')),
  raw_json      TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_fills_order  ON fills(order_id);
CREATE INDEX idx_fills_market ON fills(market_ticker, ts_ms);

CREATE TABLE bets (
  order_id          TEXT PRIMARY KEY,      -- one bet == one Kalshi order (buys only)
  user_name         TEXT NOT NULL,         -- owning user (migration 002)
  market_ticker     TEXT NOT NULL,
  side              TEXT NOT NULL CHECK (side IN ('yes','no')),
  qty_cc            INTEGER NOT NULL,      -- total bought
  open_qty_cc       INTEGER NOT NULL,      -- not yet sold or settled
  cost_micro        INTEGER NOT NULL,      -- purchase cost, excl. fees
  fees_micro        INTEGER NOT NULL,      -- buy fees + attributed sell fees
  realized_pnl_micro INTEGER NOT NULL DEFAULT 0, -- from early closes + settlement
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN
    ('open','settled_win','settled_loss','closed_early_win','closed_early_loss','voided')),
  first_fill_ts_ms  INTEGER NOT NULL,
  last_fill_ts_ms   INTEGER NOT NULL,
  posted_at         INTEGER,               -- Discord post timestamp (null = not posted)
  settled_at        INTEGER,
  created_at        INTEGER NOT NULL
);
CREATE INDEX idx_bets_market_open ON bets(market_ticker, side, status);
CREATE INDEX idx_bets_user       ON bets(user_name, status);   -- migration 002

CREATE TABLE markets (                      -- classification cache
  market_ticker TEXT PRIMARY KEY,
  event_ticker  TEXT,
  series_ticker TEXT,
  market_title  TEXT,
  event_title   TEXT,
  series_title  TEXT,
  category      TEXT,
  tags_json     TEXT,
  sport         TEXT NOT NULL,
  is_sport      INTEGER NOT NULL,           -- 0/1
  sport_source  TEXT NOT NULL,              -- 'tags'|'ticker-prefix'|'category'|'fallback'
  resolved_at   INTEGER NOT NULL
);

CREATE TABLE settlements (
  user_name     TEXT NOT NULL,              -- owning user (migration 002)
  ticker        TEXT NOT NULL,
  settled_time  TEXT NOT NULL,              -- ISO timestamp from Kalshi
  event_ticker  TEXT,
  market_result TEXT NOT NULL,              -- 'yes'|'no'|'scalar'
  value_micro   INTEGER,                    -- scalar payout per YES contract, else NULL
  revenue_micro INTEGER NOT NULL,
  fee_micro     INTEGER NOT NULL,
  raw_json      TEXT NOT NULL,
  seen_at       INTEGER NOT NULL,
  matched_bets  INTEGER NOT NULL DEFAULT 0, -- count of bets this settlement graded
  PRIMARY KEY (user_name, ticker, settled_time) -- per-user idempotency key
);
```

Migrations: `001_initial` creates the single-user schema; `002_multi_user` adds
`user_name` to `fills`/`bets` (default `'Player 1'`), rebuilds `settlements` with the
per-user PK (SQLite cannot alter a PK, so it creates a new table, copies rows tagged
`user_name = 'Player 1'`, drops the old one, and renames), and adds `idx_bets_user`.
`003_registered_users` adds a `registered_users` table (`discord_user_id` PK, unique
`name`, `api_key_id`, `private_key_pem`, `registered_at`) for self-service Discord
registration. `private_key_pem` is encrypted at rest (AES-256-GCM, see `src/crypto.ts`)
under `ENCRYPTION_KEY`, an env var deliberately kept separate from the SQLite volume so
that copying the DB file alone does not expose anyone's Kalshi key. Reads fall back to
treating an un-decryptable-but-PEM-shaped value as legacy plaintext (rows written
before this existed); `npm run migrate:encrypt-keys` rewrites those in place.

## 5. Bet lifecycle

One bet = one Kalshi **buy order** (`order_id`). Sell fills are not bets; they close
existing bets. A settlement grades all remaining open bets on its market.

```mermaid
stateDiagram-v2
    [*] --> open : first buy fill of order
    open --> open : more buy fills (same order)
    open --> closed_early_win : fully sold before settlement, pnl > 0
    open --> closed_early_loss : fully sold before settlement, pnl < 0
    open --> voided : fully closed/settled, pnl == 0
    open --> settled_win : market settles, total pnl > 0
    open --> settled_loss : market settles, total pnl < 0
```

Win/loss is decided by **total net P&L** (realized + settlement − fees), not by market
result alone. This grades early closes, partial closes, and scalar settlements
uniformly. `voided` (pnl exactly 0) counts in neither W nor L.

### 5.1 Fill processing (single transaction per fill)

1. `INSERT OR IGNORE` into `fills` on `trade_id` (row tagged with the fill's
   `user_name`). If ignored → duplicate → **stop** (this makes WS/backfill overlap
   and reconnect races safe).
2. Advance the user's `fills_cursor_ts_ms:<userName>` = max(cursor, ts_ms).
3. `action = 'buy'`: upsert `bets[order_id]`: accumulate `qty_cc`, `open_qty_cc`,
   `cost_micro += side_price_micro * count_cc / 100` (integer, exact: price micro ×
   cc / 100 — always integral since price ≤ 1e6 and cc granularity 1), 
   `fees_micro += fee_micro`, update `last_fill_ts_ms`.
   - Cost uses the **side price**: YES buys cost `yes_price`, NO buys cost
     `$1 − yes_price` per contract.
   - A buy on a bet that is already terminal (the order filled again after a full
     sell) sets status back to `open`, clears `settled_at`, and keeps realized pnl.
4. `action = 'sell'`: match FIFO against `bets` where
   `(user_name, market_ticker, side, status='open', open_qty_cc > 0)` ordered by
   `first_fill_ts_ms` — the `user_name` filter keeps users' positions from crossing
   even on the same market/side:
   - For each matched bet, close `q = min(open_qty_cc, remaining sell qty)`:
     `realized_pnl_micro += (sell_side_price_micro − avg_cost_micro_per_cc) * q`
     computed as `(sell_side_price * q − cost * q / open-basis)` in integers with
     explicit rounding toward zero; `open_qty_cc −= q`; attribute sell fee
     proportionally to `fees_micro`.
   - If `open_qty_cc` hits 0 → status by net pnl: `closed_early_win` / 
     `closed_early_loss` / `voided`. Emit `betClosedEarly`.
   - Sell quantity exceeding all open bets (position predates the app): log, keep the
     fill row, no bet mutation.

### 5.2 Posting rule (new bet)

Post one Discord message per bet (order). To capture multi-fill orders that execute in
a burst, posting is debounced ~0.75 s after the latest fill of an unposted bet (keeps
fill-to-post latency under the 2 s target), then `posted_at` is set. Later fills for an already-posted order update the DB silently.
Every new bet posts (there is no sport gate). Backfilled bets post with a
"(backfilled)" marker.

### 5.3 Settlement processing (reconciler)

Each user's reconciler polls `GET /portfolio/settlements?min_ts=
{settlements_cursor_ts:<userName>}` every `RECONCILE_INTERVAL_SEC` (default 300),
paginating fully via `cursor`. Per settlement, in one transaction (for that user):

1. `INSERT OR IGNORE` into `settlements` on `(user_name, ticker, settled_time)`.
   Ignored → duplicate → stop (idempotent replays). The same market settlement can
   therefore be recorded once per user.
2. Grade every bet for that `user_name` on `ticker` with `status='open'` and
   `open_qty_cc > 0`:
   - Payout per cc of held side:
     - binary: `market_result == side ? 10_000 : 0` micro per cc.
     - scalar: YES payout = `value` cents → `value * 100` micro per cc; NO payout =
       `(100 − value) * 100` micro per cc.
   - `realized_pnl_micro += payout_per_cc * open_qty_cc − remaining_cost` where
     remaining cost is the proportional share of `cost_micro` for `open_qty_cc`.
   - `open_qty_cc = 0`, `settled_at = now`, status = sign of
     `realized_pnl_micro − fees_micro` → `settled_win` / `settled_loss` / `voided`.
3. Advance `settlements_cursor_ts:<userName>` = max(cursor, settled_time − 60 s
   overlap window); the settlements PK dedupes the overlap.
4. Emit `betSettled` per graded bet (posting handled by orchestrator), and one
   debounced leaderboard refresh per reconcile pass.

Settlements with no matching open bets are stored, logged, `matched_bets = 0`, not
posted.

### 5.4 Backfill (missed fills)

On startup and on every WS reconnect (per user): `GET /portfolio/fills?min_ts=` that
user's cursor minus a 5-minute overlap window, paginate fully, feed each fill through
§5.1 with `source='backfill'` and the user's name. Fill dedupe on `trade_id` makes
overlap harmless. REST fill rows map to WS shape (REST returns the same core fields).

## 6. Module boundaries

| Module | Path | Interface (summary) |
|---|---|---|
| Config | `src/config.ts` | zod-validated shared env + numbered/legacy user scan → typed `Config` (`{ users: UserConfig[]; ... }`); fail fast |
| Signer | `src/kalshi/sign.ts` | `signKalshi(privateKeyPem, ts, method, path) → base64` |
| REST client | `src/kalshi/client.ts` | typed read-only methods: `getFills`, `getSettlements`, `getMarket`, `getSeries`, `getSeriesList`, `getEvent`, `getBalance`; auto-pagination helpers; 429/5xx exponential backoff + jitter, honors Retry-After; **no order endpoints** |
| Fill listener | `src/kalshi/fillListener.ts` | `FillListener extends EventEmitter` — events: `fill(msg)`, `connected`, `disconnected(info)`; heartbeat watchdog (force reconnect after `WS_SILENCE_TIMEOUT_MS`, default 30 s; client pings every 10 s); reconnect backoff 1 s → 60 s |
| DB | `src/db/` | `openDb(path)`, migrations, repos: `fillsRepo`, `betsRepo`, `marketsRepo`, `settlementsRepo`, `metaRepo`, `leaderboardQuery` |
| Classifier | `src/classify/` | `classifyMarket(ticker) → { sport, isSport, source }`, SQLite-cached; mapping data in `src/classify/sportMap.ts` |
| Discord | `src/discord/` | `DiscordPoster` with rate-limit queue (5 msgs / 5 s + 429 retry_after); embed builders `newBetEmbed`, `settlementEmbed`, `leaderboardEmbed`, `opsAlertEmbed`; `TrackerBot` (gateway/slash commands, non-fatal) |
| Users | `src/userManager.ts` | `UserManager` — starts/stops/replaces per-user pipelines at runtime (env at boot, Discord `/register` at runtime) |
| Reconciler | `src/reconcile/` | `Reconciler` (per user) — `runOnce()`, interval loop, uses that user's settlements cursor and grades that user's bets, emits `betSettled`, `passComplete(settledCount)` |
| Leaderboard | `src/leaderboard.ts` | `computeLeaderboard(db)`, `postLeaderboard()`; CLI entry `npm run leaderboard` |
| Orchestrator | `src/index.ts` | per-user wiring (client + listener + reconciler each), per-user startup backfill and first-run cursor init, shared DB/poster/classifier/leaderboard, graceful shutdown of all listeners/reconcilers, ops alerts naming the affected user (disconnect > 2 min posts alert on recovery) |

## 7. Idempotency & crash-recovery summary

- Every external event has a DB-enforced idempotency key: fills → `trade_id` PK,
  settlements → `(user_name, ticker, settled_time)` PK.
- Every mutation triggered by an event happens in the same transaction as the
  idempotency insert; a replay that hits `OR IGNORE` performs no mutation.
- Cursors (`meta`) advance inside those transactions; both consumers re-read with an
  overlap window, so a crash between event and cursor write is safe.
- Posting is at-least-once intent, best-effort delivery: `posted_at` is set after a
  successful Discord POST; a crash mid-post can rarely double-post (accepted for
  personal use) but never drops a bet from the DB.
- Win/loss posts set `result_posted_at` only after Discord accepts them. Startup
  retries terminal bets where it is still null. Rows that were already terminal
  when the column was added are stamped, so old results are not sent again.

## 8. Grading edge cases (explicit)

| Case | Handling |
|---|---|
| Buy, hold to settlement | §5.3 binary payout vs cost |
| Buy, sell everything early | FIFO close → `closed_early_*` by realized pnl; ticker's later settlement finds no open qty |
| Buy more after that order was fully sold | Reopen to `open`, keep realized pnl; later settlement grades the new contracts |
| Partial sell, rest settles | realized pnl from close + settlement pnl on remainder; single final status by total |
| Scalar settlement | payout from `value` cents per YES contract; NO side gets `100 − value` |
| Holding YES and NO simultaneously | separate bets (different orders), each graded on its own side |
| Multiple buy orders, one market | each order is its own bet; one settlement grades all of them |
| Sell with no open bets | logged, stored, ignored (position predates app) |
| pnl exactly 0 | `voided`; excluded from W/L, included in net-profit (0) |

## 9. Leaderboard definition

Grouped by `bets.user_name` over all bets with terminal status:
wins = `settled_win + closed_early_win`, losses = `settled_loss + closed_early_loss`,
net = Σ `realized_pnl_micro − fees_micro`, plus a `bets` count. Sorted by net
descending. Voided shown in a `Push` count. Every terminal bet counts (no sport
filter). The embed renders one field per user (`LeaderboardRow`:
`{ user_name, wins, losses, pushes, net_micro, bets }`). Outside slips (§12) are
a separate aggregate and are not included here.

## 10. Configuration

Users are configured as numbered blocks `USER_<n>_*` scanned from `n=1` until a gap.
Each block is validated fully (a clear error names the exact missing var) and user
names must be unique. Zero env users is now valid: with the gateway enabled everyone
can register themselves through Discord slash commands (see §11), so only the shared
Discord vars are required.

| Var | Required | Notes |
|---|---|---|
| `USER_<n>_NAME` | yes (per user) | display name; must be unique |
| `USER_<n>_KALSHI_API_KEY_ID` | yes (per user) | UUID shown at key creation; also the anchor used to detect the block |
| `USER_<n>_KALSHI_PRIVATE_KEY` / `USER_<n>_KALSHI_PRIVATE_KEY_PATH` | one of (per user) | PEM contents (Railway, `\n`-escape tolerant) or file path (local dev); PATH wins |
| `DISCORD_BOT_TOKEN` | yes | bot must have Send Messages in channel + `applications.commands` scope |
| `DISCORD_CHANNEL_ID` | yes | 18–19 digit snowflake |
| `DISCORD_GUILD_ID` | no | snowflake; when set, slash commands register to that guild (instant) instead of globally |
| `DISCORD_GATEWAY_ENABLED` | no | `true` (default) / `false`; `false` disables the discord.js login entirely (used by the e2e test) |
| `KALSHI_ENV` | no | `prod` (default) / `demo` |
| `DB_PATH` | no | default `data/bets.db` |
| `RECONCILE_INTERVAL_SEC` | no | default `300` |
| `LOG_LEVEL` | no | default `info` |

## 11. Self-service registration (Discord slash commands)

`src/discord/bot.ts` (`TrackerBot`) logs into the Discord gateway with the `Guilds`
intent only and serves nine slash commands (`/register`, `/unregister`, `/sync`,
`/leaderboard`, `/status`, `/bets`, `/slip`, `/slip-undo`, `/outside`;
`client.application.commands.set`, scoped
to `DISCORD_GUILD_ID` when set, otherwise global). Gateway login and command
registration are **non-fatal**: on failure the bot logs "slash commands unavailable"
and bet posting continues over REST (`DiscordPoster`). discord.js is used only for the
gateway/interaction surface; all channel posting still goes through `DiscordPoster`.

- `/register` opens a modal (so keys never appear as command options or channel
  messages) with the API Key ID and PEM private key. On submit the app normalizes the
  PEM, validates it by calling `getBalance()` on a throwaway `KalshiClient`, derives a
  tracker name from the member's display name (disambiguated against existing names),
  stores it in `registered_users` keyed by Discord user id, and starts the user's
  pipeline immediately (tracked from registration time via first-run cursor init).
- `/unregister` deletes the caller's stored key and stops their pipeline, keeping
  their historical bets and leaderboard entries.
- `/leaderboard` posts the leaderboard now; `/status` lists tracked users (env +
  registered) and whether each listener is currently connected.
- `/slip` files one settled bet from another book (Hard Rock, PrizePicks, Underdog,
  DraftKings, or a named Other). It runs only in `DISCORD_CHANNEL_ID`. Payout is
  cash that came back, including the stake. The screenshot is posted back on the
  reply; the database stores the hash, mime type, and message id, not the bytes.
  It counts on `/outside` only.
- `/slip-undo` removes the caller's latest slip, or the id in the slip footer, and
  deletes that channel message.
- `/outside` posts the outside leaderboard to the bets channel. `/leaderboard` is
  unchanged.

Per-user pipelines (client + fill listener + reconciler + backfill) are owned by
`UserManager` (`src/userManager.ts`) so they can be started/stopped/replaced at
runtime; env users and stored `registered_users` are both started at boot.

**Rejected keys** (`src/rejectedKeys.ts`): a Kalshi 401 at startup pauses that one
account instead of exiting. The boot that finds it posts one channel notice, records
the key id under `meta['rejected_key_id:<userName>']`, and, for a registered user,
deletes the row from `registered_users` (bets and leaderboard history stay). Later
boots skip an account whose key id still matches that mark, so a restart does not
repost the notice; a different key id is tried again, and a successful start clears
the mark.

**Legacy single-user compatibility:** if no `USER_1_*` vars exist but
`KALSHI_API_KEY_ID` does, one user is built from the legacy `KALSHI_API_KEY_ID` +
`KALSHI_PRIVATE_KEY`/`KALSHI_PRIVATE_KEY_PATH`, named from `USER_NAME` (default
`Player 1`, matching migration 002's default).

## 12. Outside slips

Settled bets from other books live in `outside_slips` (migration `008_outside_slips`),
not in `bets`. One screenshot is one row: a parlay, a flex, or a casino ticket is not
split. There is no open-slip tracking and no grading pass.

Payout is cash that came back, including the stake. Net is `payout_micro − stake_micro`.
The table rejects anything else:

| Result | Rule |
|---|---|
| win | payout > stake (a bonus win is stake 0 and payout > 0) |
| push | payout = stake |
| loss | payout < stake, including a total loss typed as 0 |
| lost bonus | stake 0, payout 0, result loss |

A slip whose badge says won but whose cash back is less than the stake is filed as a
loss. Money is integer micro-dollars, parsed with `parseDollarsToMicro` after `$` and
commas are stripped.

The row stores Discord user id, the display name at filing time, the book label, the
result, stake, payout, an optional note, the SHA-256 of the screenshot, its mime type,
and the Discord message id of the bot's reply. The image bytes are not stored. A second
insert of the same bytes is a no-op reply ("already filed"). `/slip` downloads the
attachment only after deferring, caps it at 8MB, and accepts png, jpeg, or webp.

`/outside` groups by Discord user id. The name on the board is `registered_users.name`
when that Discord id has a row (the name column only; the stored key is not decrypted),
otherwise the newest slip's display name. Sorted by net, same record line as §9.
`db.leaderboard()` still reads `bets` only, and a settlement still posts that board only.
