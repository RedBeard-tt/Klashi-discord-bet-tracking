# Announcements

A feature deploy posts one update. A fix deploy restarts the bot and posts nothing. Settled bets keep their normal result card and do not get a second callout. There is no `/announce` command.

## What counts as a feature

The commit that the deploy lands on is the only one that matters. Railway ships the tip of the push, and the image does not contain git history.

| Tip commit subject | Channel |
|---|---|
| `feat: show each parlay leg` | Post. Title is the text after the prefix. |
| `feat(bets): show each parlay leg` | Post. Scope is dropped. |
| `feat!: show each parlay leg` | Post. |
| `fix: …`, `docs: …`, `chore: …`, `refactor: …`, `test: …`, or a plain sentence | No post. |

The prefix is lowercase `feat`, optional scope in parentheses, optional `!`, then `:`. The body after the subject is the embed description. A `feat:` with no body posts the title only.

A push that mixes a feature and a fix only announces when the newest commit is `feat:`. Otherwise the feature is missed.

```
feat: show each parlay leg on the bet card

Parlays now list every pick on its own line.
```

## When it posts

On startup, after the Discord poster exists and before Kalshi backfill, compare this deploy's commit SHA to `meta.announced_commit_sha`.

- No SHA available (local `npm run dev`, or a build with no git metadata): do nothing. Do not write meta.
- Meta missing and the commit is not `feat:`: write the SHA and do not post.
- Meta missing and the commit is `feat:`: post, then write the SHA, same as a later feature deploy. This is how the commit that adds announcements announces itself.
- SHA matches meta: do nothing. A crash restart of the same deploy does not post again.
- SHA differs and the commit is not `feat:`: write the new SHA. No post.
- SHA differs and the commit is `feat:`: post, then write the SHA only if `DiscordPoster.post` returns a message id. A null result (posting disabled, rate limit, or network failure) leaves the old SHA so the next start tries again.

The embed is gold, not the orange ops alert (`opsAlertEmbed`). Title is the subject with the `feat` prefix removed, with a party emoji in front. Description is the commit body. Footer is `Just shipped`.

## Where the title and body come from

One git commit holds both. The subject line is the title. The body, after the blank line, is the description.

```
feat: the channel just got louder

This bot used to restart in silence. Those days are over, and honestly it was getting suspicious.

**When a feature ships**
You get one gold post, like this one. The headline is the feature. The rest is what actually changed. A bugfix deploy still sneaks in quietly, and if the bot crashes and boots the same version again, it will not tell you twice. Once is enough. We are not that excited.
```

That posts a gold embed titled **🎉 the channel just got louder**, with the rest as the description.

A push to the GitHub branch Railway watches redeploys by itself. That boot reads `RAILWAY_GIT_COMMIT_SHA` and `RAILWAY_GIT_COMMIT_MESSAGE` (the first line only). The text after `feat:` is the title. Railway does not pass the commit body, so a push deploy posts the title with no description unless `release-note.json` was baked for that same sha.

`scripts/write-release-note.mjs` runs `git log -1` on a machine that still has the repo and writes `{ sha, subject, body }`. That file is for `railway up`, which does not set the GitHub commit variables. Run the script before `railway up` so the upload carries the body. The Dockerfile copies that file into the runtime image (`RELEASE_NOTE_PATH`). It does not copy `.git`.

Commit a placeholder `{ "sha": "", "subject": "", "body": "" }` so the Docker `COPY` still succeeds when the script was not run. An empty sha with no Railway commit variables posts nothing. A Railway sha whose message is missing, and whose file sha does not match, posts nothing.

Do not `ENV` empty `RAILWAY_GIT_*` build args into the image. Do not run the script from `npm run dev`.

## First commit

Implement on `main`. `/fade` and `/follow` stay on `fade-follow` and are out of scope. Commit the implementation as a feature. On the deploy that first runs this code, meta is empty and the tip commit is `feat:`, so that boot posts the announcement and then stores the SHA.

The commit that adds the feature:

```
feat: the channel just got louder

This bot used to restart in silence. Those days are over, and honestly it was getting suspicious.

**When a feature ships**
You get one gold post, like this one. The headline is the feature. The rest is what actually changed. A bugfix deploy still sneaks in quietly, and if the bot crashes and boots the same version again, it will not tell you twice. Once is enough. We are not that excited.
```

## Code

- Pure parser in `src/releaseNote.ts`: commit subject + body → `{ announce: false }` or `{ announce: true, title, body }`.
- `updateEmbed(title, message)` in `src/discord/embeds.ts` for a feature deploy.
- `App.start` calls one function that loads the note, applies the meta rules, and posts through the existing `DiscordPoster`. Settlement stays the normal result card only. No slash command, no `DISCORD_ANNOUNCER_IDS`.

## Tests

- Parser: `feat`, `feat(scope)`, `feat!` announce; `fix` and a plain subject do not; scope and prefix are stripped; body is kept separate.
- Startup: a first `feat` SHA posts then stores; a first non-`feat` SHA stores and does not post; the same SHA is not posted; a new `fix` SHA stores and does not post; a new `feat` SHA posts then stores; a null post leaves the old SHA.
- Missing note: meta unchanged, nothing posted.
