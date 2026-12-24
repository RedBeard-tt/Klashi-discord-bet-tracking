# Parlay Leg Brackets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a lost parlay card, replace the ✅ / ❌ in front of each leg with a colored `[✓]` / `[x]`, and show `[-]` on a leg with no result yet.

**Architecture:** The three marks are small images owned by the bot's own Discord app ("application emojis"). At startup the bot looks them up by name, uploads any that are missing, and keeps their message tags in memory. The card builder puts a tag in front of each leg. If Discord refuses, the same card posts with plain-text brackets.

**Tech stack:** Node 22, TypeScript, ESM, Vitest. No new dependencies.

**Spec:** the Design section below.

## Design

```
[x] 🟢 YES · Charlotte vs Orlando · Orlando wins
[-] 🟢 YES · Chicago vs Miami · Miami wins
[✓] 🟢 YES · Cleveland vs Washington · Cleveland wins
```

**Why images.** Discord cannot color ordinary text. Approaches considered:

| Approach | Result |
|---|---|
| Custom images (chosen) | Colored on every device. The rest of the card is untouched. |
| `ansi` code block | Real colored text, but every pick sits in a gray monospace box. |
| Plain `[✓]` text | No color. Kept as the fallback. |

**Rules**

| Leg | Mark |
|---|---|
| Picked side paid $1 | `[✓]`, green check |
| Picked side paid $0 | `[x]`, red x |
| Anything else: unsettled, voided, partial, unreadable | `[-]`, gray dash |

- Brackets are gray on all three. The images are the same width, so lines align.
- The 🟢 / 🔴 dot, the YES/NO text, title, color bar, Net P&L and footer do not change.
- Lost parlays only. New bets, wins, voids, early closes, single bets, `/bets` and the leaderboard do not change.
- If no leg result could be read, the card posts with no marks, as it does today.
- Cards are not edited after posting, so a `[-]` stays.

## Global Constraints

- Branch `fix/parlay-leg-brackets` from `origin/main`, in its own worktree. The uncommitted include-closed-bet work in the main checkout stays out of it.
- Commit and PR subjects start with `fix:`, so nothing is announced.
- Author and committer: `Travis Tannery <100550145+RedBeard-tt@users.noreply.github.com>`. No co-author trailer, no agent signature.
- An icon failure never throws out of startup and never blocks a post. Never log the bot token.
- No schema change. Emoji ids are looked up on every boot, not stored.
- Existing callers of `settlementEmbed(bet, market)` compile unchanged.

## Review Focus

1. Discord is down, slow, or returns 401/429 at boot: the bot still starts and cards use text brackets (Task 1).
2. The bot restarts: nothing is uploaded twice (Task 1).
3. A Discord rate-limit pause is active at boot: no emoji calls are made, because probing extends the ban (Task 3).
4. Only some uploads succeed: the card uses text for all three, never a mix (Task 1).
5. A very long parlay: the description stays within 4096 characters and no image tag is cut in half (Task 2).

---

### Task 1: The three images and the startup lookup

**Files:**
- Create: `scripts/make-leg-icons.mjs`, which draws the PNGs and writes the next file
- Create: `src/discord/legIconImages.ts`, generated base64 (the image ships only `dist/`, so PNG files would not reach Railway)
- Create: `src/discord/legIcons.ts`
- Test: `test/legIcons.test.ts`

**Produces:**

```ts
// legIconImages.ts
export const LEG_ICON_PNG: { leg_hit: string; leg_miss: string; leg_open: string }; // base64

// legIcons.ts
export interface LegIcons { hit: string; miss: string; open: string }
export const TEXT_LEG_ICONS: LegIcons; // { hit: '[\u2713]', miss: '[x]', open: '[-]' }
export async function loadLegIcons(opts: {
  botToken: string;
  apiBase: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number; // default 10_000, one budget for all calls together
}): Promise<LegIcons>;
```

**Image values** (128x128 PNG, transparent, round line ends):

| Part | Color | Thickness | Points |
|---|---|---|---|
| Left bracket | `#949BA4` | 10 | 36,18 → 16,18 → 16,110 → 36,110 |
| Right bracket | `#949BA4` | 10 | 92,18 → 112,18 → 112,110 → 92,110 |
| Check | `#3BA55D` | 14 | 42,66 → 57,83 → 87,45 |
| X | `#ED4245` | 14 | 45,45 → 83,83 and 83,45 → 45,83 |
| Dash | `#949BA4` | 14 | 46,64 → 82,64 |

- [ ] **Step 1: Write the generator, run it, and look at the images.** Use only `node:zlib` and `node:fs`. Run `node scripts/make-leg-icons.mjs`. Check all three on dark and light backgrounds at 22px.
- [ ] **Step 2: Write the failing tests** in `test/legIcons.test.ts`, using a fake `fetchImpl`:
  - `uploads all three when the app has none`: calls are `GET /applications/@me`, `GET /applications/42/emojis`, then three `POST`s with body `{ name, image }` where `image` starts with `data:image/png;base64,`. Every call sends `Authorization: Bot <token>`. The result is `{ hit: '<:leg_hit:1>', miss: '<:leg_miss:2>', open: '<:leg_open:3>' }`.
  - `reuses existing emojis`: the list returns all three, so there are zero `POST`s.
  - `uploads only the missing one`: the list returns two, so there is one `POST`.
  - `falls back to text`: for a network error, a 401, a 429, and a failed third upload, the result equals `TEXT_LEG_ICONS`, nothing throws, and a 429 is not retried.
  - `gives up when Discord hangs`: with `timeoutMs: 20` and a fetch that only rejects on abort, the result equals `TEXT_LEG_ICONS`.
  - `images are valid`: each base64 value decodes to a PNG signature, 128x128, under 256 KiB.
- [ ] **Step 3:** Run `npx vitest run test/legIcons.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement `loadLegIcons`.** The list response is `{ items: [{ id, name }] }`; the create response is the emoji object. Share one `AbortSignal.timeout(timeoutMs)`. On any failure, log one warning with the status or error and return `TEXT_LEG_ICONS`.
- [ ] **Step 5:** Run the same command. Expected: PASS.
- [ ] **Step 6:** Commit: `fix: add bracket images for parlay leg results`

### Task 2: Use the brackets on the card

**Files:**
- Modify: `src/discord/embeds.ts` (`pickLine`, `picksBlock`, `settlementEmbed`)
- Test: `test/discord.test.ts:327`

**Consumes:** `LegIcons`, `TEXT_LEG_ICONS` from Task 1.

**Produces:**

```ts
export function settlementEmbed(
  bet: BetRow,
  market: MarketInfo | undefined,
  legMarks?: Array<LegMark | null>,
  legIcons: LegIcons = TEXT_LEG_ICONS,
): DiscordMessage;
```

- [ ] **Step 1: Update and add tests.**
  - In the existing loss test, `['hit', 'miss', null]` now gives:
    ```ts
    expect(lines[0]).toBe('[\u2713] 🟢 **YES** · Mahomes 2+ passing touchdowns');
    expect(lines[1]).toBe('[x] 🟢 **YES** · Chiefs moneyline');
    expect(lines[2]).toBe('[-] 🔴 **NO** · Over 47.5');
    ```
  - `uses the uploaded images when given`: with custom `legIcons`, the lines start with `<:leg_hit:1> 🟢`, `<:leg_miss:2> 🟢`, `<:leg_open:3> 🔴`.
  - `leaves a loss with no marks plain`: with `legMarks` undefined, line 0 starts with `🟢 **YES**`.
  - `keeps a long marked parlay whole`: 60 legs of 100 characters with 19-digit emoji ids. The description is at most 4096 characters, every leg line starts with a complete tag, and the last line matches `/^…and \d+ more$/`.
  - The existing test for wins and early closes stays as is and must still pass.
- [ ] **Step 2:** Run `npx vitest run test/discord.test.ts`. Expected: the new bracket assertions FAIL.
- [ ] **Step 3: Implement.** When `legMarks` is present, every leg gets an icon, and a `null` or absent entry uses `open`. When it is undefined, no leg does. Keep `WIN_EMOJI` and `LOSS_EMOJI`, which `/bets` still uses.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `fix: show brackets for each leg on a lost parlay`

### Task 3: Connect it at startup and prove it end to end

**Files:**
- Modify: `src/index.ts` (`App.start`, `App.postSettlement`)
- Modify: `test/e2e.test.ts` (mock Discord and Kalshi servers, one new test)
- Modify: `scripts/preview-discord.ts` (add a lost parlay card)
- Modify: `docs/DESIGN.md:249-260`

**Consumes:** `loadLegIcons`, `TEXT_LEG_ICONS`, and the fourth argument of `settlementEmbed`.

- [ ] **Step 1: Teach the e2e mocks the new calls.**
  - Discord: answer `GET /applications/@me` with `{ id: '42' }`, `GET /applications/42/emojis` with `{ items: [] }`, and each emoji `POST` with `{ id, name }`. Record these separately so they do not count as channel posts, which existing tests read by position.
  - Kalshi: `KXMVE-E2E` returns three `mve_selected_legs` (`LEG-A`, `LEG-B`, `LEG-C`, all `yes`). `GET /markets?tickers=` returns results `yes`, `no`, and `''`.
- [ ] **Step 2: Write the failing e2e test** `marks each leg of a lost parlay`. Send a live fill on `KXMVE-E2E`, then a losing settlement. The loss card's three lines start with the `leg_hit`, `leg_miss` and `leg_open` tags, in that order. Exactly three emoji uploads were recorded.
- [ ] **Step 3:** Run `npm run build`, then `npx vitest run test/e2e.test.ts`. Expected: the new test FAILS and the others PASS.
- [ ] **Step 4: Wire it up.**
  - `App` holds `private legIcons: LegIcons = TEXT_LEG_ICONS`.
  - In `start()`, after `announceFeatureDeploy` and before any Kalshi pipeline starts, set it from `loadLegIcons`.
  - Skip that call when `discordPostingEnabled` is false, or when `discord_paused_until_ms` in `meta` is in the future. Log the reason. The next boot tries again.
  - `postSettlement` passes `this.legIcons` to `settlementEmbed`.
- [ ] **Step 5: Test the skip.** Put the condition in `legIcons.ts` as `shouldLoadLegIcons(postingEnabled: boolean, pausedUntilMs: number, nowMs: number): boolean`. Cover posting off, pause active, pause expired, and no pause in `test/legIcons.test.ts`.
- [ ] **Step 6:** Update `docs/DESIGN.md` §5.3 with the three marks, the startup lookup, and the text fallback. Add a lost parlay with hit, miss and open legs to `scripts/preview-discord.ts`.
- [ ] **Step 7:** Run `npm run build`, then `npm test`. Expected: everything PASSES and the e2e file is not skipped.
- [ ] **Step 8:** Commit: `fix: load parlay leg brackets at startup`

### Task 4: Ship

- [ ] **Step 1:** Push the branch and open a PR titled `fix: show brackets for each leg on a lost parlay`.
- [ ] **Step 2:** Travis reviews and merges. Merging deploys to Railway.
- [ ] **Step 3:** After the deploy, check that the Railway log has no leg icon warning. The next lost parlay card shows the brackets.

To see a card before merging, Travis can run `node --env-file=.env --import tsx scripts/preview-discord.ts`. It posts sample cards to whichever channel `.env` names and uploads the three images to that bot's app.

**Rollback:** revert the PR. The images left on the Discord app are harmless, and old cards keep showing them.
