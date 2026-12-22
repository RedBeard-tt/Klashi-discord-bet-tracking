# Agent notes

## Landing changes

Open a pull request for finished work. `main` is the branch Railway deploys, and it updates when that pull request merges.

A commit subject that starts with `feat:` posts one announcement embed on the first boot of that deploy. Use `feat:` only when the change should be announced. Any other subject restarts the service and posts nothing. Always use a `fix:` or `feat:` subject line on pull requests unless Travis says otherwise; `feat:` is only for a change that should be announced, and `fix:` is the prefix for everything else, including docs. Name branches the same way as pull request subjects: a feature branch starts with `feat/`, everything else starts with `fix/`, and do not use a `cursor/` prefix.

Every commit should read as if Travis wrote it. Author and committer are `Travis Tannery <100550145+RedBeard-tt@users.noreply.github.com>`, the identity already on this repo. Do not co-sign. No `Co-authored-by` trailer, no `Cursor Agent` author, and no agent SSH signature. The environment will add the trailer and sign as the agent unless you override both for that commit. Do not rewrite old commits to strip trailers already on `main`.

## Building

`docs/DESIGN.md` is the source of truth for schema, money, grading, and idempotency. Match it when behavior changes. Node.js 22, TypeScript, ESM.

Before pushing to `main`, run `npm test` and `npm run build`. Tests live in `test/` and run with Vitest. The end-to-end test boots `dist/index.js`, so build first if you want it to run. Do not import `src/index.ts` from a test. Loading it reads config and starts the tracker.

- Money is integer micro-dollars (`_micro`). Quantity is integer centi-contracts (`_cc`). Do not use floats for either.
- A new external event needs a database primary key so a replay is a no-op. Cursor updates belong in the same transaction as the insert.
- Schema changes are new files in `src/db/migrations/`. Do not edit a migration that has already shipped.
- The Kalshi client is read-only. Do not add order-placement or order-cancel endpoints.
- One user's bad key, a Discord gateway failure, or a single failed post must not exit the process. Exit only for something that makes the whole tracker unable to run, so Railway can restart it.
- Do not log private keys, bot tokens, or PEM contents. A key id prefix is enough to identify an account.
- Keep a user's Kalshi client, websocket listener, and reconciler private to that user. The database, Discord poster, classifier, and leaderboard stay shared.

## Good to know

One process watches each person's Kalshi fills, posts bets to Discord, grades them at settlement, and keeps a leaderboard. Personal use, a handful of users. Deploy steps are in [docs/DEPLOY.md](docs/DEPLOY.md).

State is one SQLite file, `data/bets.db`, on a Railway volume mounted at `/app/data`. Do not add a Docker `VOLUME`, and do not drop root in the image. Railway owns that mount as root, and a non-root process cannot create the database (`SQLITE_CANTOPEN`). The restart policy is `ALWAYS`, and there is one replica.

A Kalshi 401 skips that account: the log names them, the channel gets one notice, and `/status` shows `key rejected`. Everyone else keeps running. That notice is posted once, not on every restart. The rejected key id is kept in `meta` (`rejected_key_id:<name>`) and a registered user's stored key is deleted, so later boots skip the account in silence. A new key id for that name is tried again, and a successful start clears the mark. `details: "NOT_FOUND"` means that key id is not on the host `KALSHI_ENV` calls. `prod` is `https://external-api.kalshi.com`. A demo key against production returns this. A 5xx still exits so Railway retries it.

Slash commands (`/register`, `/unregister`, `/sync`, `/leaderboard`, `/status`, `/bets`) need the Discord gateway. Bet, settlement, and leaderboard posts go through `DiscordPoster` over REST and keep working when gateway login fails. Discord allows ~1000 gateway logins per rolling day and every boot spends one, so a crash loop drains the budget and `Not enough sessions remaining` locks slash commands out until the reset the error names. The retry sleeps until then. That is the real cost of exiting the process on something a single user caused. Keep the `error` and `shardError` listeners on the discord.js client: an EventEmitter with no `error` listener rethrows, and this process exits on an uncaught exception. Logs are JSON. The Railway phone view shows only `msg` until the line is expanded, so put the user name in the message text.

`/register` stores the PEM in SQLite under `ENCRYPTION_KEY` (AES-256-GCM). Keep that variable off the volume. Rotating it makes stored keys unreadable, and startup throws while loading them. `USER_<n>_*` keys live only in the environment, not in the database. On Railway paste the PEM into `USER_<n>_KALSHI_PRIVATE_KEY` (a literal `\n` is fine). `USER_<n>_KALSHI_PRIVATE_KEY_PATH` is for a file on the machine running the process. The container does not load a `.env` file. Local scripts do, via `--env-file`.

The first run for a user starts from now. An empty fills cursor is set to the current time so boot does not post that account's whole history. Downtime is backfilled from the cursor with a 5-minute overlap and deduped on `trade_id`. One bet is one Kalshi buy order. Sells close bets.

Kalshi signatures are RSA-PSS or Ed25519. Both work. `src/kalshi/sign.ts` is the source of truth. The auth paragraph in the design doc still describes only RSA.
