// Release-time check only. Never run this from extension activation.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const repo = 'can1357/oh-my-pi';
const ledger = await readFile(new URL('../TODO.md', import.meta.url), 'utf8');
const design = ledger.match(/\]\((docs\/superpowers\/specs\/[^)]+\.md)\)/)?.[1];
assert(design, 'No linked OMP inventory in TODO.md');
const doc = await readFile(new URL(`../${design}`, import.meta.url), 'utf8');
const baseline = ledger.match(/github\.com\/can1357\/oh-my-pi\/releases\/tag\/(v[\d.]+)/)?.[1];
assert(baseline && doc.includes(`/releases/tag/${baseline})`), 'Baseline and inventory release differ');

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'omp-vscode-release-check' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}
const [release, npm] = await Promise.all([
  `https://api.github.com/repos/${repo}/releases/latest`, 'https://registry.npmjs.org/-/package/@oh-my-pi/pi-coding-agent/dist-tags',
].map(async u => JSON.parse(await fetchText(u))));
// Binary releases can precede npm publication. A newer release on either channel needs an audit.
assert.match(npm.latest, /^\d+\.\d+\.\d+$/, 'Expected a stable npm version');
assert(!release.prerelease && release.tag_name === baseline && npm.latest.localeCompare(baseline.slice(1), 'en', { numeric: true }) <= 0,
  `Audit needed: documented ${baseline}, GitHub stable ${release.tag_name}, npm latest ${npm.latest}`);
console.log(`GitHub stable: ${release.tag_name}; npm latest: ${npm.latest}`);

const families = ['modes', 'collaboration', 'session', 'commit', 'lifecycle', 'marketplace', 'skills', 'control'];
const [rpc, cli, ...slash] = await Promise.all(['modes/rpc/rpc-types.ts', 'cli-commands.ts', ...families.map(g => `slash-commands/builtin-${g}.ts`)].map(async file =>
  ts.createSourceFile(file, await fetchText(`https://raw.githubusercontent.com/${repo}/${baseline}/packages/coding-agent/src/${file}`), ts.ScriptTarget.Latest, true).statements));
function array(statements, name) {
  for (const s of statements) if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
    if (name.test(d.name.getText()) && ts.isArrayLiteralExpression(d.initializer)) return d.initializer.elements;
  }
  throw new Error(`Upstream registry not found: ${name}`);
}
const props = el => Object.fromEntries(el.properties.filter(p => p.name).map(p => [p.name.getText(), p]));
function compare(section, column, names) {
  const rows = doc.split(`## ${section}\n`)[1].split('\n## ')[0].split('\n').filter(line => line.startsWith('|'));
  const documented = rows.flatMap(line => Array.from(line.split('|')[column].matchAll(/`([^`]+)`/g), m => m[1]));
  assert.deepEqual(documented.sort(), names.sort(), `Reconcile ${section}, column ${column}`);
  console.log(`${section} [${column}]: ${names.length} names match`);
}
const union = rpc.find(n => ts.isTypeAliasDeclaration(n) && n.name.text === 'RpcCommand').type;
compare('Session RPC inventory', 2, union.types.map(t => t.members.find(m => m.name?.getText() === 'type').type.literal.text));
compare('CLI inventory and fallback rules', 2, array(cli, /^commands$/).map(props).flatMap(p => [p.name.initializer.text, ...(p.aliases?.initializer.elements.map(x => x.text) ?? [])]));
const text = [], tui = [];
for (const stmts of slash) for (const el of array(stmts, /^BUILTIN_.*_SLASH_COMMANDS$/)) {
  if (ts.isCallExpression(el)) { assert.equal(el.expression.getText(), 'speedToggle'); text.push('/' + el.arguments[0].text); continue; }
  const p = props(el), shared = p.handle || el.properties.some(x => ts.isSpreadAssignment(x) && x.expression.expression?.getText() === 'replyHandlers');
  assert(shared || p.handleTui, `Unclassified slash command: ${p.name.initializer.text}`);
  (shared ? text : tui).push('/' + p.name.initializer.text);
}
compare('Slash commands, tools and extensions', 2, text);
compare('Slash commands, tools and extensions', 3, tui);
