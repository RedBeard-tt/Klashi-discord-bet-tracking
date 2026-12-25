/**
 * Rules about src/ that the compiler cannot express. Each error names what to use
 * instead. Run by `npm run check`. Add a rule here when a mistake has happened twice
 * and no type or design change can rule it out.
 */
import { relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(process.argv[2] ?? '.'); // another checkout, to try a rule on an old commit
const config = ts.getParsedCommandLineOfConfigFile(resolve(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
const checker = program.getTypeChecker(); // also links each node to its parent, which the rules read
const errors = [];

function report(node, message) {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  errors.push(`${relative(root, file.fileName).replaceAll('\\', '/')}:${line + 1} ${message}`);
}

/** One client per service holds its token, its backoff, and its pause. */
const HTTP_CLIENTS = ['src/discord/rest.ts', 'src/kalshi/client.ts'];
function onlyClientsFetch(node, path) {
  if (!ts.isIdentifier(node) || node.text !== 'fetch' || HTTP_CLIENTS.includes(path)) return;
  if (ts.isTypeQueryNode(node.parent) || (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return;
  report(node, 'fetch() skips the rate-limit pause. Call Discord with DiscordRest.call (src/discord/rest.ts) and Kalshi with a KalshiClient method (src/kalshi/client.ts).');
}

/** These run once per account, so a line without the name cannot be acted on. */
const PER_USER = ['src/kalshi/fillListener.ts', 'src/reconcile/index.ts'];
function perUserLogsNameTheUser(node, path) {
  if (!ts.isImportSpecifier(node) || !PER_USER.includes(path)) return;
  if ((node.propertyName ?? node.name).text === 'log') report(node, 'This code belongs to one account. Use userLog(userName) from src/log.ts instead of log.');
}

const RULES = [onlyClientsFetch, perUserLogsNameTheUser];

for (const file of program.getSourceFiles()) {
  const path = relative(root, file.fileName).replaceAll('\\', '/');
  if (!path.startsWith('src/')) continue;
  const visit = (node) => {
    for (const rule of RULES) rule(node, path);
    ts.forEachChild(node, visit);
  };
  visit(file);
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
