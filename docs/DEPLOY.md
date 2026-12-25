# Deployment Runbook — Railway

The tracker runs as a single always-on worker container on Railway (hobby plan,
~$5/mo) with a persistent volume for the SQLite database. Restart-on-crash plus the
WebSocket reconnect/backfill logic give near-100% uptime with a zero-missed-bets
guarantee (fills during any outage are backfilled and posted late, marked
"(backfilled)").

## One-time credential setup

1. **Kalshi API key**: kalshi.com -> Account & security -> API Keys -> Create Key.
   Save the downloaded private key file and the displayed key ID (UUID).
2. **Discord bot**: discord.com/developers -> New Application -> Bot -> Reset Token
   (save it). Under Installation/OAuth2, invite the bot to your server with the
   **View Channel** and **Send Messages** permissions, and — so the `/register`,
   `/unregister`, `/sync`, `/leaderboard`, `/status`, and `/bets` slash commands work — the
   **`applications.commands`** OAuth scope. If you added the bot before slash commands
   existed, re-invite it with that scope added.
3. **Channel ID**: Discord -> User Settings -> Advanced -> enable Developer Mode,
   then right-click your channel -> Copy Channel ID.
4. **Encryption key**: generate a value for `ENCRYPTION_KEY` with `openssl rand -base64
   32` (or PowerShell: `[Convert]::ToBase64String((1..32|%{Get-Random -Max 256}))`).
   This encrypts anyone's key at rest if they use `/register` — store it as a Railway
   variable, separate from the volume/backups.

## Verify locally first (Windows PowerShell)

```powershell
npm install
Copy-Item .env.example .env
# fill in .env (point each USER_<n>_KALSHI_PRIVATE_KEY_PATH at that user's .key file)
npm test
npm run smoke:rest       # proves Kalshi auth works
npm run smoke:discord    # posts a test embed to your channel
npm run dev              # starts the tracker; look for "listening for fills"
```

Local scripts load `.env` with Node's `--env-file` flag. On Railway, set the same
variables in the service dashboard (or CLI); the container runs `node dist/index.js`
without a `.env` file.

## Deploy to Railway

Using the Railway CLI (`npm install -g @railway/cli`):

Connect the GitHub repo in the Railway dashboard. `railway.json` builds from the
`Dockerfile` and restarts on failure. A push to the watched branch redeploys on
its own.

A tip commit whose subject starts with `feat:` posts one gold embed on the first
boot of that deploy. Railway passes the first line of the commit message
(`RAILWAY_GIT_COMMIT_MESSAGE`), and the text after `feat:` is the title. A `fix:`
or other deploy restarts and posts nothing. Pushing the same commit again does
not post a second time.

`railway up` does not get those GitHub commit variables. For a CLI upload, run
`npm run release-note` after the commit you want announced, then `railway up`,
so the image carries the subject and the commit body.

### Persistent volume (required)

In the Railway dashboard: service -> Settings -> Volumes -> **New Volume**, mount
path `/app/data`. Without this the SQLite file is wiped on every deploy; with it,
`data/bets.db` (plus WAL files) survives restarts and redeploys.

### Environment variables (service -> Variables)

Users are numbered blocks `USER_<n>_*` scanned from `n=1` until a gap. Repeat the
per-user rows for each user (`USER_1_*`, `USER_2_*`, ...).

| Variable | Value |
|---|---|
| `USER_<n>_NAME` | display name for user _n_ (must be unique) |
| `USER_<n>_KALSHI_API_KEY_ID` | user _n_'s key UUID (also the anchor that marks the block present) |
| `USER_<n>_KALSHI_PRIVATE_KEY` | full PEM contents of user _n_'s .key file (paste as multiline, or with `\n` escapes) |
| `ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts `/register`-submitted keys at rest. Keep it out of the volume/backups. |
| `DISCORD_BOT_TOKEN` | bot token |
| `DISCORD_CHANNEL_ID` | channel snowflake |
| `DISCORD_GUILD_ID` | _(optional)_ your server's snowflake; set it so slash commands appear **instantly** in that guild. Left unset, commands register globally and can take up to ~1 hour to propagate. |
| `DISCORD_GATEWAY_ENABLED` | _(optional)_ `true` (default). Set `false` to skip the gateway/slash-command login entirely (bet posting still works). |
| `KALSHI_ENV` | `prod` (or `demo` to trial-run) |
| `DB_PATH` | `data/bets.db` (default; matches the volume mount) |

The `USER_<n>_*` blocks are **optional**: users can also add themselves at runtime with
the `/register` slash command (their Kalshi key is stored on the persistent volume).
You can deploy with zero env users and onboard everyone through Discord. Legacy
single-user vars (`KALSHI_API_KEY_ID` + `KALSHI_PRIVATE_KEY`/`_PATH`, optional
`USER_NAME`) still work when no `USER_1_*` vars are set.

### Slash commands & self-registration

Once deployed, invite each participant to run `/register` in the channel: it opens a
private modal for their Kalshi API Key ID and PEM private key, validates them against
Kalshi, and starts tracking their bets from that moment on — including importing any
open positions they already held (announced as one summary embed). Their private key
is encrypted with `ENCRYPTION_KEY` before it's written to the database.

If you're upgrading a deployment that already has registered users from before
`ENCRYPTION_KEY` existed, the app rewrites those plaintext rows to ciphertext
automatically on boot (idempotent). You can also run `npm run migrate:encrypt-keys`
locally against a DB copy. `/sync` re-checks
for untracked active positions on demand; `/unregister` deletes their
stored key and stops tracking (their history stays on the leaderboard); `/leaderboard`
posts the board on demand; `/status` shows who is tracked and each listener's
connection state; `/bets [user]` privately shows a user's active and settled bets
(defaults to the caller). If commands don't appear, confirm the bot was invited with the
`applications.commands` scope and, for instant availability, set `DISCORD_GUILD_ID`.

If the logs say `discord gateway login failed ... Not enough sessions remaining`, the
bot has spent its ~1000 gateway logins for the rolling day. Every boot spends one, so a
restart loop is what empties it. Nothing fixes this before the reset time printed in the
error; the tracker sleeps until then and bet posting is unaffected the whole time.

While slash commands are down, add users from a shell in the deployed container.
The command asks for the display name, Discord user id, Kalshi key id, and private
key, checks the key with Kalshi before storing it, encrypts it the same way
`/register` does, and clears a previous rejection for that name. It then asks
whether to add another user.

```powershell
railway ssh -- node dist/cli/add-registered-user.js
```

The Discord id is a snowflake: Developer Mode, right-click the person, Copy User ID.
Paste the whole PEM, including the BEGIN and END lines. Reuse the revoked user's
exact old name so their bets and fills cursor stay attached. Restart the service
once everyone is stored; the running process does not reload them.

To count a bet that settled shortly before someone registered, run this in the
container. It prints what it would add. Add `--apply` to write the bets, post each
result, and post the leaderboard. Running it again never adds a bet twice, and it
retries a card Discord refused.

```powershell
railway ssh -- node dist/cli/include-closed-bet.js "Latino Heat" --hours 24
```

To start the leaderboard over, `node dist/cli/reset-settled.js` prints how many finished
bets and settlements it would delete, and `--apply` deletes them. Open bets stay. It
cannot be undone, so copy `/app/data/bets.db` first.

To load a PEM into a variable from PowerShell for pasting:

```powershell
Get-Content .\kalshi-private-key.key -Raw | Set-Clipboard
```

### Verifying the deployment

1. Deploy logs should end with `"msg":"listening for fills"` and `"startup complete"`.
2. Place a small bet on Kalshi; the Discord post should appear within ~2 seconds.
3. Restart the service from the dashboard; logs should show the backfill run and the
   database keeping its state (no duplicate posts for already-posted bets).

## Health monitoring

- Logs are structured JSON on stdout (Railway log viewer filters on `"level":"error"`).
- If the WebSocket is down for more than 2 minutes, the tracker posts a status embed
  to the Discord channel when it reconnects.
- The process exits on unrecoverable errors; Railway's ALWAYS restart policy brings
  it back, and startup backfill covers the gap.

## Local Docker test (optional, requires Docker)

```powershell
docker build -t bet-tracker .
docker run --rm -it --env-file .env -e USER_1_KALSHI_PRIVATE_KEY="$(Get-Content .\kalshi-player1.key -Raw)" -v bet-tracker-data:/app/data bet-tracker
```

Note: `USER_<n>_KALSHI_PRIVATE_KEY_PATH` from `.env` won't resolve inside the
container; pass `USER_<n>_KALSHI_PRIVATE_KEY` with the PEM contents instead (it takes
effect because PATH is unset in the container). Repeat `-e` for each user.
