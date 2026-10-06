import { readFileSync } from 'node:fs';
import { updateEmbed, type DiscordMessage } from './discord/embeds.js';
import { log } from './log.js';

/**
 * `feat` commits announce. Optional scope in parentheses and an optional `!`
 * are allowed; both are dropped. Anything else (`fix`, `chore`, a plain
 * sentence) does not announce. The body is the embed description, separate
 * from the title.
 */
const FEAT_SUBJECT = /^feat(?:\([^)]*\))?!?:[ \t]*(.*)$/;

export const ANNOUNCED_COMMIT_SHA_KEY = 'announced_commit_sha';

export type ParsedRelease = { announce: false } | { announce: true; title: string; body: string };

export function parseReleaseNote(subject: string, body: string): ParsedRelease {
  const match = FEAT_SUBJECT.exec(subject.trim());
  if (!match) return { announce: false };
  return { announce: true, title: (match[1] ?? '').trim(), body: body.trim() };
}

interface ReadyNote {
  sha: string;
  subject: string;
  body: string;
}

type NoteLoad = { kind: 'skip'; reason: 'missing' | 'no-sha' } | { kind: 'ready'; note: ReadyNote };

/** First line is the subject. A blank line, then the rest, is the body. */
export function splitCommitMessage(message: string): { subject: string; body: string } {
  const normalized = message.replace(/\r\n/g, '\n').trim();
  if (!normalized) return { subject: '', body: '' };
  const newline = normalized.indexOf('\n');
  if (newline === -1) return { subject: normalized, body: '' };
  return {
    subject: normalized.slice(0, newline).trim(),
    body: normalized.slice(newline + 1).replace(/^\n+/, '').trim(),
  };
}

function readNoteFile(path: string, readFile: (path: string) => string): ReadyNote | null {
  let raw: string;
  try {
    raw = readFile(path);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  return {
    sha: typeof rec.sha === 'string' ? rec.sha.trim() : '',
    subject: typeof rec.subject === 'string' ? rec.subject : '',
    body: typeof rec.body === 'string' ? rec.body : '',
  };
}

/**
 * A GitHub push deploy sets `RAILWAY_GIT_COMMIT_SHA` and
 * `RAILWAY_GIT_COMMIT_MESSAGE` (the first line of the commit). That is enough
 * to announce without `release-note.json`. When the file's sha matches, its
 * body wins, because Railway does not pass the commit body.
 * No Railway sha and an empty file (local `npm run dev`) posts nothing.
 */
function loadReleaseNote(
  path: string,
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string,
): NoteLoad {
  const railwaySha = (env.RAILWAY_GIT_COMMIT_SHA ?? '').trim();
  const fromRailway = splitCommitMessage(env.RAILWAY_GIT_COMMIT_MESSAGE ?? '');
  const file = readNoteFile(path, readFile);

  if (railwaySha) {
    if (file && file.sha === railwaySha) {
      return {
        kind: 'ready',
        note: {
          sha: railwaySha,
          subject: file.subject || fromRailway.subject,
          body: file.body || fromRailway.body,
        },
      };
    }
    if (!fromRailway.subject) return { kind: 'skip', reason: 'no-sha' };
    return { kind: 'ready', note: { sha: railwaySha, subject: fromRailway.subject, body: fromRailway.body } };
  }

  if (!file) return { kind: 'skip', reason: 'missing' };
  if (!file.sha) return { kind: 'skip', reason: 'no-sha' };
  return { kind: 'ready', note: file };
}

/**
 * Apply the deploy-announcement rules and post through the existing poster.
 * A null post leaves the stored SHA alone so the next start tries again.
 */
export async function announceFeatureDeploy(opts: {
  releaseNotePath: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
  getMeta: (key: string) => string | undefined;
  setMeta: (key: string, value: string) => void;
  post: (message: DiscordMessage) => Promise<string | null>;
}): Promise<void> {
  const loaded = loadReleaseNote(
    opts.releaseNotePath,
    opts.env ?? process.env,
    opts.readFile ?? ((p) => readFileSync(p, 'utf8')),
  );
  if (loaded.kind === 'skip') return;

  const { sha, subject, body } = loaded.note;
  if (opts.getMeta(ANNOUNCED_COMMIT_SHA_KEY) === sha) return;

  const parsed = parseReleaseNote(subject, body);
  if (!parsed.announce) {
    opts.setMeta(ANNOUNCED_COMMIT_SHA_KEY, sha);
    log.info('deploy recorded without a feature announcement', { sha });
    return;
  }

  const messageId = await opts.post(updateEmbed(parsed.title, parsed.body));
  if (messageId === null) {
    log.warn('feature announcement was not posted; will retry on next start', { sha });
    return;
  }
  opts.setMeta(ANNOUNCED_COMMIT_SHA_KEY, sha);
  log.info('feature deploy announced', { sha, messageId });
}
