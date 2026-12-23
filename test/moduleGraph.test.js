'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { discoverModules, assetPath, entryModules } = require('../src/patch/moduleGraph');
const { recognize, discoverRoleModules } = require('../src/patch/structuralInstallation');
const { selectDefinition, sha256, transform } = require('../src/patch/integrity');
const { locateInstallation, installationTargets } = require('../src/codexLocator');
const { changeAll } = require('../src/patch/patcher');
const { backupPath } = require('../src/patch/backup');
const { receiptPath, validate } = require('../src/patch/receipt');
const { assessPackage } = require('../scripts/check-codex-compatibility');
const { diagnostics } = require('../src/diagnostics');
const profiles = require('../src/patch/definitions');
const { parse } = require('../src/patch/structure');

async function fixtures() {
  const read = name => fs.readFile(path.join(__dirname, 'fixtures', name), 'utf8');
  const [host, app, header, splitHeader, notification, localHeader, localRow] = await Promise.all([
    read('structuralHost.js'), read('structuralApp.js'), read('structuralHeader.js'), read('splitHeader.js'), read('splitNotification.js'),
    read('localOnlyHeader.js'), read('localOnlyRow.js')
  ]);
  const row = parse(app).body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'row');
  return { host, app, header, splitHeader, notification, localHeader, localRow, row: app.slice(row.start, row.end) };
}
function graphReader(files, reads = []) {
  return async file => {
    reads.push(file);
    if (!files.has(file)) throw new Error(`Missing graph fixture: ${file}`);
    return Buffer.from(files.get(file));
  };
}
async function layout(kind) {
  const f = await fixtures();
  const gui = kind === 'local-only' ? [
    ['webview/assets/local-ui.js', `${f.notification}\n${f.localRow}`], ['webview/assets/local-history.js', f.localHeader]
  ] : kind === 'split' ? [
    ['webview/assets/nested/events.mjs', f.notification], ['webview/assets/items.js', f.row], ['webview/assets/history.js', f.splitHeader]
  ] : kind === 'single' ? [['webview/assets/everything.js', `${f.app}\n${f.header}`]] : [
    ['webview/assets/app-initial-abc.js', f.app], ['webview/assets/header-def.js', f.header]
  ];
  const files = new Map([['out/extension.js', f.host], ['webview/index.html', '<script src="./assets/boot.js" type="module"></script>'],
    ['webview/assets/boot.js', gui.map(([file]) => `import(${JSON.stringify('./' + file.slice('webview/assets/'.length))});`).join('\n')], ...gui]);
  return { files, gui };
}
async function temporaryInstallation(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-graph-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [file, content] of files) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
  const profile = selectDefinition('99.8.7', process.platform, process.arch, profiles);
  const resolve = async restoration => installationTargets(path.join(root, 'out/extension.js'),
    await locateInstallation(root, profile, restoration), restoration);
  return { root, profile, resolve };
}

test('thirteen startup modules use the shared graph budget and still patch and restore normally', async t => {
  const html = await fs.readFile(path.join(__dirname, 'fixtures', 'manyEntries.html'), 'utf8');
  const entries = entryModules(html);
  assert.equal(entries.length, 13);
  assert.deepEqual(entryModules(html + '<script type="module" src="./assets/883398.ea23aa2318.js"></script>'), entries);
  const f = await fixtures();
  const files = new Map([['out/extension.js', f.host], ['webview/index.html', html],
    ...entries.map((file, index) => [file, index === entries.length - 1 ? `${f.app}\n${f.header}` : 'export {};'])]);
  const reads = [];
  const assets = await discoverRoleModules(graphReader(files, reads));
  assert.ok(entries.every(file => reads.includes(file)));
  assert.equal(recognize(Buffer.from(f.host), assets).length, 2);
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  await changeAll(targets, 'apply');
  assert.ok((await changeAll(await installed.resolve(), 'apply')).every(result => !result.changed));
  await changeAll(await installed.resolve(true), 'restore');
  for (const item of targets) assert.equal(await fs.readFile(item.target, 'utf8'), files.get(path.relative(installed.root, item.target)));
  assert.equal((await assessPackage(profiles[0], Buffer.from(f.host), graphReader(files), '99.8.7')).status, 'recognized-structure');
});

test('startup discovery retains graph limits and refuses unsafe or missing entrypoints', () => {
  const large = Array.from({ length: 20001 }, (_, i) => `<script type="module" src="./assets/${i}.js"></script>`).join('');
  assert.throws(() => entryModules(large), /Webview HTML exceeds size limit/);
  assert.equal(entryModules(Array.from({ length: 64 }, (_, i) => `<script type="module" src="./assets/${i}.js"></script>`).join('')).length, 64);
  for (const html of ['<script src="./assets/classic.js"></script>', '<script type="module"></script>',
    '<script type="module" src="https://example.com/a.js"></script>', '<script type="module" src="../outside.js"></script>',
    '<base href="https://example.com"><script type="module" src="./assets/a.js"></script>',
    '<script type="module" src="./assets/a.js" src="./assets/b.js"></script>']) {
    assert.throws(() => entryModules(html));
  }
});

for (const [kind, count] of [['combined', 3], ['split', 4], ['single', 2], ['local-only', 3]]) {
  test(`${kind} layout discovers roles without filename prefixes, patches and restores ${count} targets`, async t => {
    const { files } = await layout(kind);
    const reads = [];
    const modules = await discoverRoleModules(graphReader(files, reads));
    const targets = recognize(Buffer.from(files.get('out/extension.js')), modules);
    assert.equal(targets.length, count);
    assert.deepEqual(targets.flatMap(target => target.roles).sort(), ['history', 'host', 'notifications', 'rows']);
    assert.equal(reads[0], 'webview/index.html');
    const installed = await temporaryInstallation(t, files);
    let resolved = await installed.resolve();
    await changeAll(resolved, 'apply');
    assert.ok((await changeAll(await installed.resolve(), 'apply')).every(result => !result.changed));
    const record = JSON.parse(await fs.readFile(receiptPath(resolved[0].target), 'utf8'));
    assert.equal(record.schema, 2);
    assert.equal(record.targets.length, count);
    // A mixed state after interruption remains exactly recoverable.
    await fs.writeFile(resolved[1].target, files.get(path.relative(installed.root, resolved[1].target)));
    await changeAll(await installed.resolve(true), 'restore');
    for (const item of resolved) assert.equal(await fs.readFile(item.target, 'utf8'), files.get(path.relative(installed.root, item.target)));
    // Watcher and runtime discover the same layout through the same reader.
    assert.equal((await assessPackage(profiles[0], Buffer.from(files.get('out/extension.js')), graphReader(files), '99.8.7')).status, 'recognized-structure');
  });
}

test('cycles, re-exports, template-string dynamic imports and unrelated orphan files are handled deliberately', async () => {
  const { files, gui } = await layout('split');
  files.set('webview/assets/boot.js', 'export * from "./bridge.mjs";');
  files.set('webview/assets/bridge.mjs', 'import "./boot.js";' + gui.map(([file]) => `import(\`./${file.slice('webview/assets/'.length)}\`);`).join(''));
  files.set('webview/assets/orphan.js', files.get(gui[2][0]));
  const reads = [];
  assert.equal(recognize(Buffer.from(files.get('out/extension.js')), await discoverRoleModules(graphReader(files, reads))).length, 4);
  assert.equal(reads.filter(file => file === 'webview/assets/boot.js').length, 1);
  assert.ok(!reads.includes('webview/assets/orphan.js'));
});

test('two recognized roles in the inspected graph are ambiguous; strings and comments are not imports', async () => {
  const { files, gui } = await layout('split');
  files.set('webview/assets/duplicate.js', files.get(gui[2][0]));
  files.set('webview/assets/boot.js', files.get('webview/assets/boot.js') + 'import "./duplicate.js";');
  await assert.rejects(discoverRoleModules(graphReader(files)), /Ambiguous.*history/);
  const read = graphReader(new Map([
    ['webview/index.html', '<!-- <script type="module" src="./assets/fake.js"></script> --><script type="module" src="./assets/a.js"></script>'],
    ['webview/assets/a.js', '// import "./absent.js"\nconst decoy="import(\'./also-absent.js\')";']
  ]));
  assert.equal((await discoverModules(read, () => true)).length, 1);
});

test('unsupported paths, missing modules and malformed modules fail before any patch', async () => {
  for (const source of ['import "../../../outside.js";', 'import "https://example.com/code.js";', 'import "./%2e%2e/escape.js";',
    'import "./missing.js";', 'import(']) {
    const files = new Map([['webview/index.html', '<script type="module" src="./assets/a.js"></script>'], ['webview/assets/a.js', source]]);
    await assert.rejects(discoverModules(graphReader(files), () => false));
  }
  assert.equal(assetPath('webview/assets/nested/a.mjs'), true);
  for (const file of ['webview/assets/../outside.js', 'webview/assets/a/../../outside.js', 'out/other.js', '/webview/assets/a.js', 'webview/assets/.hidden.js']) {
    assert.equal(assetPath(file), false, file);
  }
});

test('old three-file receipts restore without HTML and migrate using verified originals', async t => {
  const { files } = await layout('combined');
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  const old = { schema: 1, version: installed.profile.version, targets: [] };
  for (const item of targets) {
    const original = await fs.readFile(item.target);
    const definition = { ...item.definition, points: item.definition.points.map(point => ({ ...point,
      after: point.after.replaceAll('entry.conversation?.conversationId ?? entry.conversation?.id', 'entry.conversation?.id')
        .replaceAll('conversation.conversationId ?? conversation.id', 'conversation.id') })) };
    const patched = transform(original, definition);
    await fs.writeFile(backupPath(item.target, item.definition), original);
    await fs.writeFile(item.target, patched);
    old.targets.push({ relativePath: path.relative(installed.root, item.target), originalHash: sha256(original), patchedHashes: [sha256(patched)] });
  }
  await fs.writeFile(receiptPath(targets[0].target), JSON.stringify(old));
  await fs.unlink(path.join(installed.root, 'webview/index.html'));
  assert.ok((await installed.resolve(true)).every(item => item.definition.receiptOnly));
  // Reapply upgrades the receipt and retains the exact older patch hashes.
  await changeAll(await installed.resolve(), 'apply');
  const migrated = JSON.parse(await fs.readFile(receiptPath(targets[0].target), 'utf8'));
  assert.equal(migrated.schema, 2);
  for (const [index, target] of migrated.targets.entries()) assert.ok(target.patchedHashes.includes(old.targets[index].patchedHashes[0]));
  await changeAll(await installed.resolve(true), 'restore');
  for (const item of targets) assert.equal(await fs.readFile(item.target, 'utf8'), files.get(path.relative(installed.root, item.target)));
});

test('receipt role corruption or path substitution is refused', async t => {
  const { files } = await layout('split');
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  const receipt = targets[0].definition.receipt.value;
  assert.doesNotThrow(() => validate(receipt, installed.profile.version));
  for (const mutate of [r => r.targets[1].roles.push('history'), r => r.targets[1].roles = [],
    r => r.targets[1].relativePath = 'webview/assets/../escape.js', r => r.targets[0].roles = ['rows']]) {
    const broken = structuredClone(receipt); mutate(broken);
    assert.throws(() => validate(broken, installed.profile.version), /Invalid installation receipt/);
  }
});

test('a missing backup in a split installation refuses recovery without replacing any file', async t => {
  const { files } = await layout('split');
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  await changeAll(targets, 'apply');
  const before = await Promise.all(targets.map(item => fs.readFile(item.target)));
  await fs.unlink(backupPath(targets.at(-1).target, targets.at(-1).definition));
  for (const restore of [false, true]) await assert.rejects(installed.resolve(restore));
  assert.deepEqual(await Promise.all(targets.map(item => fs.readFile(item.target))), before);
});

test('unknown native picker does not block sidebar installation and diagnostics survives an integrity failure', async t => {
  const { files } = await layout('combined');
  const source = files.get('out/extension.js');
  const method = parse(source).body[0].body.body.find(node => node.key.name === 'provideChatSessionItems');
  files.set('out/extension.js', source.slice(0, method.start) + 'async provideChatSessionItems(){return []}' + source.slice(method.end));
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  assert.equal(targets[0].definition.nativeSessionDisplay, 'stock');
  await changeAll(targets, 'apply');
  const receipt = JSON.parse(await fs.readFile(receiptPath(targets[0].target), 'utf8'));
  assert.equal(receipt.nativeSessionDisplay, 'stock');
  const vscode = { extensions: { getExtension: () => ({ extensionPath: installed.root, packageJSON: { version: installed.profile.version } }) },
    workspace: { workspaceFolders: [], getConfiguration: () => ({ inspect: () => ({}), get: (_key, fallback) => fallback }) } };
  const context = { extension: { packageJSON: { version: '0.3.12' } }, globalState: { get: (_key, fallback) => fallback } };
  const valid = await diagnostics(vscode, context, 'applied');
  assert.equal(valid.nativeSessionDisplay, 'stock');
  assert.equal(valid.patched, true);
  assert.equal(valid.displayTargets.length, 3);
  await fs.appendFile(targets[0].target, '\n// unknown bytes');
  const failed = await diagnostics(vscode, context, 'failed');
  assert.equal(failed.target, targets[0].target);
  assert.equal(failed.currentSHA256, sha256(await fs.readFile(targets[0].target)));
  assert.match(failed.compatibility, /SHA-256 mismatch/);
});

async function rspackLayout() {
  const f = await fixtures();
  const boot = 'var registry={boot(m,exports,load){load.e(101);load.e(202);load.e(303);load.e(404)}};'+
    'function requireModule(){}requireModule.m=registry;'+
    'requireModule.u=id=>`assets/async/${id}.${({101:"aaaa1111",202:"bbbb2222",303:"cccc3333",404:"dddd4444",505:"eeee5555"})[id]}.js`;';
  const wrap = (id, source) => `export const __webpack_modules__={${id}(m,exports,load){${source}}};`;
  return new Map([
    ['out/extension.js', f.host], ['webview/index.html', '<script type="module" src="./assets/boot.js"></script>'],
    ['webview/assets/boot.js', boot],
    ['webview/assets/async/101.aaaa1111.js', wrap('events', f.notification)],
    ['webview/assets/async/202.bbbb2222.js', wrap('row', f.localRow)],
    ['webview/assets/async/303.cccc3333.js', wrap('history', f.localHeader)],
    ['webview/assets/async/404.dddd4444.js', wrap('history', f.localHeader)],
    ['webview/assets/async/505.eeee5555.js', 'throw new Error("Unreferenced vendor code must never execute");']
  ]);
}

test('Rspack follows literal chunk requests, patches every same-module history copy, and restores them exactly', async t => {
  const files = await rspackLayout(), reads = [];
  const assets = await discoverRoleModules(graphReader(files, reads));
  assert.ok(!reads.includes('webview/assets/async/505.eeee5555.js'));
  assert.equal(assets.length, 4);
  const installed = await temporaryInstallation(t, files);
  const targets = await installed.resolve();
  assert.equal(targets.length, 5);
  await changeAll(targets, 'apply');
  const receipt = JSON.parse(await fs.readFile(receiptPath(targets[0].target), 'utf8'));
  assert.equal(receipt.schema, 3);
  assert.equal(receipt.targets.filter(target => target.moduleIds?.history === 'history').length, 2);
  const malformed = structuredClone(receipt);
  malformed.targets.at(-1).moduleIds.history = 'different';
  assert.throws(() => validate(malformed, installed.profile.version), /module copies/);
  assert.ok((await changeAll(await installed.resolve(), 'apply')).every(result => !result.changed));
  await changeAll(await installed.resolve(true), 'restore');
  for (const item of targets) assert.equal(await fs.readFile(item.target, 'utf8'), files.get(path.relative(installed.root, item.target)));
});

test('Rspack rejects distinct modules competing for a role and unsafe or ambiguous chunk tables', async () => {
  const files = await rspackLayout();
  const copy = 'webview/assets/async/404.dddd4444.js';
  files.set(copy, files.get(copy).replace('__webpack_modules__={history(', '__webpack_modules__={different('));
  await assert.rejects(discoverRoleModules(graphReader(files)), /Ambiguous Codex history role/);
  for (const fault of ['hash', 'duplicate', 'runtime']) {
    const changed = await rspackLayout();
    const boot = changed.get('webview/assets/boot.js');
    changed.set('webview/assets/boot.js', fault === 'hash' ? boot.replace('aaaa1111', '../escape')
      : fault === 'duplicate' ? boot.replace('202:"bbbb2222"', '101:"bbbb2222"') : boot + boot.replaceAll('requireModule', 'anotherRuntime'));
    await assert.rejects(discoverRoleModules(graphReader(changed)), /chunk/);
  }
});
