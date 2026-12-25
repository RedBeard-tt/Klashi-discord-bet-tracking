/**
 * Every check this repo has, behind one command: `npm run check`. CI runs the same one.
 * They run side by side. The quick ones are done while the tests are still building.
 */
import { spawn } from 'node:child_process';

const CHECKS = [
  // Railway builds with `npm ci`, which refuses a lockfile that package.json has moved past.
  ['lockfile matches package.json (fix: npm install, then commit package-lock.json)', 'npm ci --dry-run --ignore-scripts --no-audit --no-fund'],
  ['types in src, test, and scripts', 'npx --no-install tsc -p tsconfig.check.json'],
  ['commit author, message, and branch name (scripts/check-commits.mjs)', 'node scripts/check-commits.mjs'],
  ['rules about src (scripts/check-source.mjs)', 'node scripts/check-source.mjs'],
  ['build and tests', 'npm test'],
];

function run([name, command]) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => {
      console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${((Date.now() - started) / 1000).toFixed(1)}s ${name}`);
      if (code !== 0) console.log(output.trim().replace(/^/gm, '     '));
      resolve(code === 0);
    });
  });
}

const passed = await Promise.all(CHECKS.map(run));
process.exit(passed.every(Boolean) ? 0 : 1);
