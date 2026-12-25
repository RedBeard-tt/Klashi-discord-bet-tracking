/**
 * The commit rules in AGENTS.md, for every commit this branch adds to main. An agent's
 * environment adds its own author, trailer, and signature unless told not to, so a rule
 * on paper is not enough. Run by `npm run check`.
 *
 *   node scripts/check-commits.mjs [<range>]      default: origin/main..HEAD
 */
import { execFileSync } from 'node:child_process';

const NAME = 'Travis Tannery';
const EMAIL = '100550145+RedBeard-tt@users.noreply.github.com';
const TRAVIS = `${NAME} <${EMAIL}>`;
const GITHUB = 'GitHub <noreply@github.com>'; // commits made with a button on github.com
const SUBJECT = /^(feat|fix)(\([^)]*\))?!?: \S/;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const range = process.argv[2] ?? 'origin/main..HEAD';
const errors = [];

for (const sha of git('rev-list', range).split('\n').filter(Boolean)) {
  const [author, committer, parents, subject, body] = git('show', '-s', '--format=%an <%ae>%x00%cn <%ce>%x00%P%x00%s%x00%b', sha).split('\0');
  const bad = (what) => errors.push(`${sha.slice(0, 7)} "${subject}": ${what}`);
  if (author !== TRAVIS) bad(`author is ${author}`);
  if (committer !== TRAVIS && committer !== GITHUB) bad(`committer is ${committer}`);
  if (/^co-authored-by:/im.test(body)) bad('has a Co-authored-by trailer');
  if (committer !== GITHUB && /^gpgsig/m.test(git('cat-file', 'commit', sha).split('\n\n')[0])) bad('is signed');
  if (!parents.includes(' ') && !SUBJECT.test(subject)) bad('subject must start with "fix: ", or "feat: " to announce it');
}
if (errors.length > 0) {
  errors.push(
    `Fix each one with: git -c user.name="${NAME}" -c user.email="${EMAIL}" -c commit.gpgsign=false commit --amend --reset-author`,
    'and take any Co-authored-by line out of the message.',
  );
}

if (!process.argv[2]) {
  const branch = process.env.GITHUB_HEAD_REF || git('branch', '--show-current');
  if (branch && branch !== 'main' && !/^(feat|fix)\//.test(branch)) {
    errors.push(`branch "${branch}" must start with fix/, or feat/ for an announced feature: git branch -m fix/<name>`);
  }
  const title = process.env.PR_TITLE;
  if (title && !SUBJECT.test(title)) errors.push(`pull request title "${title}" must start with "fix: ", or "feat: " to announce it`);
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
