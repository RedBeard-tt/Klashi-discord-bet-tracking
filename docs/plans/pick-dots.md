# Pick Dots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the bracket and the YES/NO dot with one dot per pick that says how the pick did.

**Architecture:** Four small images owned by the bot's Discord app replace the three bracket images, using the same startup lookup and upload. Card builders pick a dot from the result alone. If Discord refuses the images, cards use plain emoji dots.

**Tech stack:** Node 22, TypeScript, ESM, Vitest. No new dependencies.

**Spec:** the Design section below. It replaces the marks in `parlay-leg-brackets.md`.

## Design

Every dot has the same light gray outline. YES and NO share the dots, and the word next to the dot says which it is.

| Dot | Means |
|---|---|
| Empty | Placed |
| Green | Hit |
| Red | Missed |
| Gray | No result yet |

The color is the result of the pick, not of the market: a NO pick that was right is green.
A single bet follows the card's net win or loss. If part of it was sold before settlement, that can differ from whether the pick was right.

| Where | Dot |
|---|---|
| New bet card, single or parlay | Empty |
| Parlay result card, won or lost | Each leg by its own result |
| Single bet result card | Green when the card says won, red when it says lost |
| Voided, or sold before settling | Gray |
| A leg whose result is missing, voided, partial, or unreadable | Gray |
| `/bets` active lines and the "now tracked" summary | Empty |
| `/bets` settled lines (✅ ❌ ➖) and the leaderboard | No change |

- A placed card is always empty and a result card is always filled. The result is still a separate card, and neither is edited later, so a gray dot stays gray.
- Won parlays need each leg's result, so the lookup that lost parlays use now runs for won ones too.
- `/bets` and the summary change because a green dot would otherwise mean "YES" there and "hit" on a card.
- The YES/NO text, titles, color bar, amounts and footer do not change.

**Approaches considered:** a light gray outline (chosen by Travis: clearest on the dark theme, faint when empty on the light theme), a black outline (empty dots nearly vanish on the dark theme), black with a light rim (visible on both), or an outline colored by side (red and green on one dot was confusing).

**Fallback:** when the images are unavailable: ⚪ placed, 🟢 hit, 🔴 missed, ⚫ no result yet.

## Global Constraints

- Branch `fix/pick-dots` from `origin/main`, in its own worktree. Subjects start with `fix:`, so nothing is announced.
- Commits as Travis, with no trailer or agent signature. `npm run check` passes before pushing.
- Discord only through `DiscordRest`, Kalshi only through `KalshiClient`.
- Do not delete `leg_hit`, `leg_miss` or `leg_open` from the Discord app. Cards already posted use them.
- No schema change.

## Review Focus

1. Discord limits the first boot partway through the four uploads: that boot uses the fallback for every dot, and the next boot uploads only what is missing (Task 1).
2. A NO pick that was right is green, never red, on both a single bet and a parlay leg (Task 2).
3. A won parlay whose results cannot be read still posts, with gray dots (Task 3).
4. A bet sold early never shows a hit or a miss (Task 2).
5. Long parlays on placed cards, `/bets` and the summary stay within 4096 characters without cutting a tag (Task 2).

---

### Task 1: The four dots

**Files:** rename with `git mv`, then change:
- `scripts/make-leg-icons.mjs` → `scripts/make-pick-dots.mjs`
- `src/discord/legIconImages.ts` → `src/discord/pickDotImages.ts` (generated)
- `src/discord/legIcons.ts` → `src/discord/pickDots.ts`
- `test/legIcons.test.ts` → `test/pickDots.test.ts`

**Produces:**

```ts
export interface PickDots { placed: string; hit: string; miss: string; open: string }
export const FALLBACK_DOTS: PickDots; // '⚪', '🟢', '🔴', '⚫'
export async function loadPickDots(opts: { rest: DiscordRest; timeoutMs?: number }): Promise<PickDots>;
```

Emoji names: `pick_placed`, `pick_hit`, `pick_miss`, `pick_open`.

Art, on a 128x128 transparent PNG centered at 64,64: outline from radius 54 in to 40, inside radius 41 so no gap shows. Outline `#C4C9CE`, green `#3BA55D`, red `#ED4245`, gray `#949BA4`. The placed dot is the outline only.

- [ ] **Step 1:** Update the generator, run it, and check all four at 22px on dark and light backgrounds.
- [ ] **Step 2:** Update the tests and watch them fail. Keep every existing failure case (401, 429, 400, network error, hang, malformed token) and expect `FALLBACK_DOTS`. Cover: none exist (four uploads, in order), all exist (none), and one missing (one). Add a pixel test: each image has the outline color at radius 47, and the center is transparent, green, red and gray in turn.
- [ ] **Step 3:** Implement `loadPickDots`. One failure returns `FALLBACK_DOTS` for all four. The 10-second budget stays.
- [ ] **Step 4:** Tests pass. Commit with Task 2, because the rename breaks `embeds.ts` until then.

### Task 2: Dots on every card

**Files:** `src/discord/embeds.ts`, `test/discord.test.ts`, `test/recordedMarkets.test.ts`

**Produces** (each `dots` defaults to `FALLBACK_DOTS`):

```ts
newBetEmbed(bet, market, opts?: { backfilled?: boolean; dots?: PickDots })
settlementEmbed(bet, market, legMarks?, dots?: PickDots)
importSummaryEmbed(userName, imported, marketInfoByTicker, dots?: PickDots)
userBetsEmbed(userName, bets, marketInfoByTicker, settledTotals?, dots?: PickDots)
```

- [ ] **Step 1:** Write failing tests with named image tags:
  - Placed single and placed parlay: `placed` on every line, for YES and NO.
  - Lost parlay with `['hit', 'miss', null]`: hit, miss and open dots, one symbol per line. The hit leg is a NO.
  - Won parlay with all legs hit: all hit dots.
  - Parlay result with no marks: all open dots.
  - Single, for YES and NO: `settled_win` is hit, `settled_loss` is miss. `voided`, `closed_early_win` and `closed_early_loss` are open.
  - `/bets` active lines and the summary use `placed`. `/bets` settled lines are unchanged.
  - 60 long legs with 19-digit ids: at most 4096 characters, with every tag whole, on both card types.
- [ ] **Step 2:** Implement. Remove `YES_EMOJI` and `NO_EMOJI` from `embeds.ts`. A parlay leg uses `legMarks?.[i] ?? 'open'`; a single bet uses its status.
- [ ] **Step 3:** Tests pass. Commit: `fix: show one dot for how each pick did`

### Task 3: Results for won parlays, and wiring

**Files:** `src/parlayLegs.ts`, `src/postResult.ts`, `src/index.ts`, `src/cli/include-closed-bet.ts`, `scripts/preview-discord.ts`, `docs/DESIGN.md` §5.3, `test/parlayLegs.test.ts`, `test/e2e.test.ts`

- [ ] **Step 1:** Write failing tests:
  - `isParlayLoss` becomes `isSettledParlay(bet, market): boolean`, true for `settled_win` and `settled_loss`, false for voided and early closes.
  - End to end: four uploads; placed cards use `pick_placed`; the single win uses `pick_hit`; the lost parlay uses `pick_hit`, `pick_miss`, `pick_open`; a won parlay uses `pick_hit` on every leg.
- [ ] **Step 2:** Implement. `parlayLossMarks` becomes `parlayMarks`. `App` holds `pickDots` and passes it to all four card builders. The closed-bet command and the preview script use `loadPickDots`.
- [ ] **Step 3:** Update `docs/DESIGN.md` §5.3 with the dot table, the won-parlay lookup, and the fallback.
- [ ] **Step 4:** Commit: `fix: fill in the dots on won parlays too`. Then `npm run check` passes.

### Task 4: Review and ship

- [ ] One fresh reviewer checks the whole branch. Fix anything important.
- [ ] Open a pull request titled `fix: show one dot for how each pick did`. Travis merges it, which deploys.
- [ ] After the deploy, check the Railway log for a warning that the dot images are unavailable, and look at the next placed card and result card.

**Rollback:** revert the pull request. The bracket images are still on the Discord app, so the old cards come straight back.
