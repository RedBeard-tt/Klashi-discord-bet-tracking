/**
 * Rules about src/ that the compiler cannot express. Each error names what to use
 * instead. Run by `npm run check`. Add a rule here when a mistake has happened twice
 * and no type or design change can rule it out.
 */
import { readdirSync, readFileSync } from 'node:fs';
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

/** An unhandled rejection exits the process, and that takes every account down. */
const USE_BACKGROUND = 'Await it, or start it with runInBackground from src/background.ts, which logs a failure instead of exiting the process.';
const isPromise = (type) => type.getProperty('then') !== undefined || (type.isUnion() && type.types.some(isPromise));
const mayBeVoid = (type) => (type.flags & ts.TypeFlags.Void) !== 0 || (type.isUnion() && type.types.some(mayBeVoid));

function noLoosePromise(node, path) {
  if (path === 'src/background.ts') return;
  const loose = ts.isVoidExpression(node) || (ts.isExpressionStatement(node) && !ts.isBinaryExpression(node.expression) && !ts.isVoidExpression(node.expression));
  if (loose && isPromise(checker.getTypeAtLocation(node.expression))) report(node, `Nothing handles this promise if it rejects. ${USE_BACKGROUND}`);
}

/** An async callback handed to setInterval, .on(), or any other caller that ignores what it returns. */
function noIgnoredAsyncCallback(node) {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return;
  const expected = checker.getContextualType(node)?.getCallSignatures()[0];
  const own = checker.getSignatureFromDeclaration(node);
  if (expected && own && mayBeVoid(expected.getReturnType()) && isPromise(own.getReturnType())) report(node, `The caller ignores the promise this callback returns. ${USE_BACKGROUND}`);
}

/**
 * Kalshi's docs list fields the live API leaves out, so a type copied from them compiles
 * and then reads undefined. Every field declared here was seen in a recorded payload, or
 * says it was not, so whoever reads it handles the gap.
 */
const recordings = new URL('../test/fixtures/kalshi/', import.meta.url);
const bodies = readdirSync(recordings).flatMap((name) => Object.values(JSON.parse(readFileSync(new URL(name, recordings), 'utf8'))));
const RECORDED = {
  RestMarket: bodies.map((b) => b.market),
  RestEvent: bodies.map((b) => b.event),
  RestSeries: bodies.map((b) => b.series),
  MveSelectedLeg: bodies.flatMap((b) => b.market?.mve_selected_legs ?? []),
};
function kalshiFieldsWereRecorded(node, path) {
  if (path !== 'src/kalshi/types.ts' || !ts.isInterfaceDeclaration(node) || !(node.name.text in RECORDED)) return;
  const samples = RECORDED[node.name.text];
  for (const field of node.members.filter(ts.isPropertySignature)) {
    const name = field.name.getText();
    if (samples.some((sample) => sample?.[name] != null) || ts.getJSDocTags(field).some((tag) => tag.tagName.text === 'unrecorded')) continue;
    report(field, `No recorded Kalshi payload has ${node.name.text}.${name}. Record one that does (npm run record:market), or tag it "@unrecorded <when it is missing>" and handle that.`);
  }
}

const RULES = [kalshiFieldsWereRecorded, onlyClientsFetch, perUserLogsNameTheUser, noLoosePromise, noIgnoredAsyncCallback];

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
