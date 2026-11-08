# Agent notes

## Landing changes

Push finished work straight to `main`. Do not open a pull request, and do not leave the change on a side branch for review. If the work is already on another branch, merge that branch into `main` and push `main`.

`main` is the branch Railway deploys. A commit subject that starts with `feat:` posts one announcement embed on the first boot of that deploy. Use `feat:` only when the change should be announced. Any other subject restarts the service and posts nothing.

## Building

`docs/DESIGN.md` is the source of truth for schema, money, grading, and idempotency. Match it when behavior changes. Node.js 22, TypeScript, ESM.

Before pushing to `main`, run `npm test` and `npm run build`. Tests live in `test/` and run with Vitest. The end-to-end test boots `dist/index.js`, so build first if you want it to run.

- Money is integer micro-dollars (`_micro`). Quantity is integer centi-contracts (`_cc`). Do not use floats for either.
- A new external event needs a database primary key so a replay is a no-op. Cursor updates belong in the same transaction as the insert.
- Schema changes are new files in `src/db/migrations/`. Do not edit a migration that has already shipped.
- The Kalshi client is read-only. Do not add order-placement or order-cancel endpoints.
- One user's bad key, a Discord gateway failure, or a single failed post must not exit the process. Exit only for something that makes the whole tracker unable to run, so Railway can restart it.
- Do not log private keys, bot tokens, or PEM contents. A key id prefix is enough to identify an account.
- Keep a user's Kalshi client, websocket listener, and reconciler private to that user. The database, Discord poster, classifier, and leaderboard stay shared.
