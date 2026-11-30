import type { Database } from 'better-sqlite3';

/** Ordered migrations; names recorded in schema_migrations. Never edit an applied one. */
const MIGRATIONS: ReadonlyArray<{ name: string; sql: string }> = [
  {
    name: '001_initial',
    sql: `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE fills (
  trade_id         TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL,
  market_ticker    TEXT NOT NULL,
  action           TEXT NOT NULL CHECK (action IN ('buy','sell')),
  side             TEXT NOT NULL CHECK (side IN ('yes','no')),
  count_cc         INTEGER NOT NULL,
  yes_price_micro  INTEGER NOT NULL,
  side_price_micro INTEGER NOT NULL,
  fee_micro        INTEGER NOT NULL,
  ts_ms            INTEGER NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('ws','backfill')),
  raw_json         TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_fills_order  ON fills(order_id);
CREATE INDEX idx_fills_market ON fills(market_ticker, ts_ms);

CREATE TABLE bets (
  order_id           TEXT PRIMARY KEY,
  market_ticker      TEXT NOT NULL,
  side               TEXT NOT NULL CHECK (side IN ('yes','no')),
  qty_cc             INTEGER NOT NULL,
  open_qty_cc        INTEGER NOT NULL,
  cost_micro         INTEGER NOT NULL,
  fees_micro         INTEGER NOT NULL,
  realized_pnl_micro INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN
    ('open','settled_win','settled_loss','closed_early_win','closed_early_loss','voided')),
  first_fill_ts_ms   INTEGER NOT NULL,
  last_fill_ts_ms    INTEGER NOT NULL,
  posted_at          INTEGER,
  settled_at         INTEGER,
  created_at         INTEGER NOT NULL
);
CREATE INDEX idx_bets_market_open ON bets(market_ticker, side, status);

CREATE TABLE markets (
  market_ticker TEXT PRIMARY KEY,
  event_ticker  TEXT,
  series_ticker TEXT,
  market_title  TEXT,
  event_title   TEXT,
  series_title  TEXT,
  category      TEXT,
  tags_json     TEXT,
  sport         TEXT NOT NULL,
  is_sport      INTEGER NOT NULL,
  sport_source  TEXT NOT NULL,
  resolved_at   INTEGER NOT NULL
);

CREATE TABLE settlements (
  ticker        TEXT NOT NULL,
  settled_time  TEXT NOT NULL,
  event_ticker  TEXT,
  market_result TEXT NOT NULL,
  value_micro   INTEGER,
  revenue_micro INTEGER NOT NULL,
  fee_micro     INTEGER NOT NULL,
  raw_json      TEXT NOT NULL,
  seen_at       INTEGER NOT NULL,
  matched_bets  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ticker, settled_time)
);
`,
  },
  {
    name: '002_multi_user',
    // Multi-user: tag fills/bets with the owning user and make the settlements
    // idempotency key per user. Existing single-user rows default to 'Player 1'
    // (matches the legacy config's default user name).
    sql: `
ALTER TABLE fills ADD COLUMN user_name TEXT NOT NULL DEFAULT 'Player 1';
ALTER TABLE bets  ADD COLUMN user_name TEXT NOT NULL DEFAULT 'Player 1';

-- SQLite cannot alter a primary key, so rebuild settlements with the per-user PK.
ALTER TABLE settlements RENAME TO settlements_old;
CREATE TABLE settlements (
  user_name     TEXT NOT NULL,
  ticker        TEXT NOT NULL,
  settled_time  TEXT NOT NULL,
  event_ticker  TEXT,
  market_result TEXT NOT NULL,
  value_micro   INTEGER,
  revenue_micro INTEGER NOT NULL,
  fee_micro     INTEGER NOT NULL,
  raw_json      TEXT NOT NULL,
  seen_at       INTEGER NOT NULL,
  matched_bets  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_name, ticker, settled_time)
);
INSERT INTO settlements (user_name, ticker, settled_time, event_ticker, market_result,
    value_micro, revenue_micro, fee_micro, raw_json, seen_at, matched_bets)
  SELECT 'Player 1', ticker, settled_time, event_ticker, market_result,
    value_micro, revenue_micro, fee_micro, raw_json, seen_at, matched_bets
  FROM settlements_old;
DROP TABLE settlements_old;

CREATE INDEX idx_bets_user ON bets(user_name, status);
`,
  },
  {
    name: '003_registered_users',
    // Self-service registration: users who register through Discord slash commands
    // are stored here, keyed by their Discord user id. private_key_pem is encrypted
    // at rest with ENCRYPTION_KEY (see src/crypto.ts) - this was plaintext originally;
    // run `npm run migrate:encrypt-keys` once on any DB created before that change.
    sql: `
CREATE TABLE registered_users (
  discord_user_id  TEXT PRIMARY KEY,
  name             TEXT NOT NULL UNIQUE,
  api_key_id       TEXT NOT NULL,
  private_key_pem  TEXT NOT NULL,
  registered_at    INTEGER NOT NULL
);
`,
  },
  {
    name: '004_market_subtitles',
    // Persist Kalshi yes/no subtitles (strike/line text) and clear the classification
    // cache so existing tickers are re-fetched with the new fields.
    sql: `
ALTER TABLE markets ADD COLUMN yes_sub_title TEXT;
ALTER TABLE markets ADD COLUMN no_sub_title TEXT;
DELETE FROM markets;
`,
  },
  {
    name: '005_combo_legs',
    // Persist structured multivariate combo legs (mve_selected_legs). Leave existing
    // rows in place: KXMVE tickers with NULL combo_legs_json are treated as stale
    // and re-fetched by the classifier.
    sql: `
ALTER TABLE markets ADD COLUMN combo_legs_json TEXT;
`,
  },
  {
    name: '006_result_posted',
    // Win/loss posts had no retry. Stamp rows that are already terminal so the
    // first boot does not repost history. New closes leave this null until Discord accepts.
    sql: `
ALTER TABLE bets ADD COLUMN result_posted_at INTEGER;
UPDATE bets SET result_posted_at = COALESCE(settled_at, created_at) WHERE status != 'open';
`,
  },
  {
    name: '007_market_line',
    // Date, bet type, and clock note. NULL competition_scope means the row was
    // cached before those fields existed, and the classifier refetches it.
    sql: `
ALTER TABLE markets ADD COLUMN event_sub_title TEXT;
ALTER TABLE markets ADD COLUMN line_note TEXT;
ALTER TABLE markets ADD COLUMN competition_scope TEXT;
`,
  },
  {
    name: '008_outside_slips',
    // Settled bets filed from other books. Separate from `bets` so a bad slip
    // cannot move Kalshi profit. The screenshot itself stays on the Discord message.
    sql: `
CREATE TABLE outside_slips (
  id               INTEGER PRIMARY KEY,
  discord_user_id  TEXT NOT NULL,
  display_name     TEXT NOT NULL,
  platform         TEXT NOT NULL,
  result           TEXT NOT NULL CHECK (result IN ('win','loss','push')),
  stake_micro      INTEGER NOT NULL CHECK (stake_micro >= 0),
  payout_micro     INTEGER NOT NULL CHECK (payout_micro >= 0),
  note             TEXT,
  slip_hash        TEXT NOT NULL UNIQUE,
  image_mime       TEXT NOT NULL,
  message_id       TEXT,
  created_at       INTEGER NOT NULL,
  CHECK (
    (result = 'win'  AND payout_micro > stake_micro) OR
    (result = 'push' AND payout_micro = stake_micro) OR
    (result = 'loss' AND payout_micro < stake_micro) OR
    (result = 'loss' AND stake_micro = 0 AND payout_micro = 0)
  )
);
CREATE INDEX idx_outside_slips_user ON outside_slips(discord_user_id, id);
`,
  },
];

export function migrate(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name),
  );
  const record = db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)');
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      record.run(m.name, Date.now());
    })();
  }
}
