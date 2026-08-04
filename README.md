# Kalshi Bet Tracker

Personal-use worker that watches your Kalshi fills in real time, posts each sports bet
to a Discord channel, reconciles wins/losses when markets settle, and maintains a
per-sport leaderboard.

- Design doc: [docs/DESIGN.md](docs/DESIGN.md)
- Verification record: [docs/VERIFICATION.md](docs/VERIFICATION.md)

## Prerequisites

- Node.js 22+
- A Kalshi API key (Account & security -> API Keys -> Create Key; save the `.key` PEM
  file and the key ID)
- A Discord bot token, with the bot added to your server and granted **View Channel**
  and **Send Messages** in the target channel
- The target channel ID (Discord: Settings -> Advanced -> Developer Mode, then
  right-click channel -> Copy Channel ID)
- An `ENCRYPTION_KEY` (32 random bytes, base64 — `openssl rand -base64 32`), used to
  encrypt at rest the Kalshi keys anyone submits via `/register`

## Local setup (Windows PowerShell)

```powershell
npm install
Copy-Item .env.example .env
# edit .env with your credentials, then:
npm run build; npm test
```

Local npm scripts load `.env` via Node's `--env-file` flag. Production (Railway/Docker)
uses platform-injected environment variables instead — no `.env` file is required there.

Run it:

```powershell
npm run dev        # run from source
npm run build; npm start    # or compiled
```

Useful commands:

```powershell
npm run leaderboard      # post the current leaderboard to Discord now
npm run smoke:rest       # verify Kalshi REST auth (prints balance + recent fills)
npm run smoke:ws         # verify WebSocket fill subscription
npm run smoke:discord    # post a test embed to the Discord channel
npm run probe:series     # dump sports series metadata evidence (public API)
```

## Deployment (Railway)

See [docs/DEPLOY.md](docs/DEPLOY.md) for the full runbook: Docker build, Railway
service creation, persistent volume for the SQLite database, and environment
variables.

## How it works

1. A WebSocket subscription to Kalshi's private `fill` channel receives every order
   fill instantly; each new bet (buy order) is classified by sport and posted to
   Discord within ~1-2 seconds.
2. Missed fills (downtime, restarts) are backfilled from `GET /portfolio/fills` on
   every startup and reconnect - no bet is ever lost, late ones are marked
   "(backfilled)".
3. Every 5 minutes the reconciler polls `GET /portfolio/settlements`, grades open
   bets (including early closes graded from sell fills), posts win/loss results, and
   refreshes the leaderboard.

All money math uses integer micro-dollars; quantities use integer centi-contracts.
State lives in a single SQLite file (`data/bets.db`).
