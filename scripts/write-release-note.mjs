/**
 * Writes release-note.json from the current HEAD so a `railway up` upload
 * carries the commit subject and body. The runtime image has no .git.
 * Not part of `npm run dev`.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const outPath = process.argv[2] ?? 'release-note.json';

function gitFormat(format) {
  // git adds one trailing newline; keep newlines inside the body.
  return execFileSync('git', ['log', '-1', `--format=${format}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).replace(/\r?\n$/, '');
}

let sha;
let subject;
let body;
try {
  sha = gitFormat('%H').trim();
  subject = gitFormat('%s').trim();
  body = gitFormat('%b').replace(/\r?\n$/, '');
} catch (err) {
  console.error(`write-release-note: git log failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

if (!sha) {
  console.error('write-release-note: git log returned an empty sha');
  process.exit(1);
}

writeFileSync(outPath, `${JSON.stringify({ sha, subject, body }, null, 2)}\n`);
