'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { rowDefinition, headerDefinition } = require('../src/patch/structuralPoints');
const { transform } = require('../src/patch/integrity');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name));

test('effective row filtering follows pending inline rename entries after vendor hooks', () => {
  const bytes = fixture('effectiveRow.js');
  const scope = { mode: 'workspace', roots: ['/a'], platform: 'linux', showCloudChats: false };
  let hooks = 0;
  const sandbox = { module: { exports: {} }, Compiler: { c: n => Array(n) },
    hooks: () => hooks++, render: row => row,
    document: { querySelector: () => ({ content: JSON.stringify(scope) }) } };
  vm.runInNewContext(transform(bytes, rowDefinition(bytes)).toString(), sandbox);
  const own = Object.freeze({ conversationId: 'own', summary: Object.freeze({ cwd: '/a' }) });
  const other = Object.freeze({ conversationId: 'other', summary: Object.freeze({ cwd: '/b' }) });
  const row = sandbox.module.exports;
  assert.equal(row({ entry: own, inlineRename: {} }), own);
  assert.equal(row({ entry: other, inlineRename: {} }), null);
  assert.equal(row({ entry: own, inlineRename: { pendingEntry: other } }), null);
  assert.equal(row({ entry: other, inlineRename: { pendingEntry: own } }), own);
  assert.equal(hooks, 4);
  scope.mode = 'all';
  assert.equal(row({ entry: other, inlineRename: {} }), other);
  for (const changed of [bytes.toString().replace('pendingEntry??ex', 'somethingElse??ex'),
    bytes.toString().replace('.c)(143)', '.c)(142)')]) {
    assert.throws(() => rowDefinition(Buffer.from(changed)));
  }
});

test('inlined history projection scopes derived lists, preserves sources, and updates on scope changes', () => {
  const bytes = fixture('rspackHeader.js');
  const definition = headerDefinition(bytes);
  assert.equal(definition.points.length, 4);
  const scope = { mode: 'workspace', roots: ['/a'], platform: 'linux', showCloudChats: false };
  const pending = Object.freeze([
    Object.freeze({ clientThreadId: 'pending', task: Object.freeze({ cwd: '/b', createdAt: 9 }) })
  ]);
  const summaries = Object.freeze([
    Object.freeze({ conversationId: 'own', cwd: '/a', createdAt: 1, updatedAt: 1 }),
    Object.freeze({ conversationId: 'other', cwd: '/b', createdAt: 2, updatedAt: 2 })
  ]);
  const memos = [], refs = [];
  const worktrees = [], identities = new Map();
  let memoIndex = 0, refIndex = 0;
  const react = { useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useMemo: (fn, dependencies) => {
      const index = memoIndex++, previous = memos[index];
      if (previous && dependencies.length === previous.dependencies.length &&
        dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return previous.value;
      const value = fn();
      memos[index] = { dependencies, value };
      return value;
    },
    useRef: value => refs[refIndex++] ??= { current: value } };
  const sandbox = { module: { exports: {} }, $: react, window: {},
    document: { querySelector: () => ({ content: JSON.stringify(scope) }) },
    ep: { H: 'worktrees' }, el: { j: 'pending' }, eo: { y: 'identities' }, ed: { s: 'created_at' },
    ec: { z: value => value }, eu: { v: { error() { throw new Error('invalid time'); } } },
    eh: { m: () => false }, ey: {},
    o: { y: atom => atom === 'worktrees' ? worktrees : pending, _: () => identities },
    // Vendor display deduplication and visibility selector dependencies.
    I: () => rows => rows,
    eg: { g: 'hidden', P: () => false }, em: { p: () => false }
  };
  vm.runInNewContext(transform(bytes, definition).toString(), sandbox);
  const derive = rows => { memoIndex = 0; refIndex = 0; return sandbox.module.exports(rows); };
  const first = derive(summaries);
  assert.deepEqual(Array.from(first, row => row.conversation?.conversationId), ['own']);
  assert.equal(derive(summaries), first);
  scope.roots = ['/b'];
  assert.deepEqual(Array.from(derive(summaries), row => row.conversation?.conversationId ?? row.pendingThreadStart.clientThreadId), ['pending', 'other']);
  scope.mode = 'all';
  assert.equal(derive(summaries).length, 3);
  assert.equal(summaries.length, 2);
  assert.equal(pending.length, 1);
  assert.throws(() => headerDefinition(Buffer.from(bytes.toString().replaceAll('localConversations:e,pendingWorktrees', 'otherConversations:e,pendingWorktrees'))));
});

test('cached menu callbacks preserve row actions and grouping updates invalidate the native if-cache', () => {
  const bytes = fixture('cachedMenuHeader.js'), definition = headerDefinition(bytes);
  const scope = { mode: 'all', roots: ['/a'], platform: 'linux', showCloudChats: false, groupChatsByProject: false };
  const entries = Object.freeze([
    Object.freeze({ kind: 'local', key: 'a', conversation: Object.freeze({ conversationId: 'a', cwd: '/a' }) }),
    Object.freeze({ kind: 'local', key: 'b', conversation: Object.freeze({ conversationId: 'b', cwd: '/b' }) })
  ]);
  const locals = entries.map(entry => entry.conversation);
  const close = () => {}, archive = () => {};
  const memos = [];
  let memoIndex = 0, cache;
  const jsx = (type, props, key) => ({ type, props, key });
  const sandbox = { module: { exports: {} }, window: {},
    document: { querySelector: () => ({ content: JSON.stringify(scope) }) },
    r: { c: size => cache ??= Array(size).fill(Symbol.for('react.memo_cache_sentinel')) },
    a: { jsx, jsxs: jsx }, b: { p: () => archive }, c: { w: () => ({}), s: 'Message' },
    d: { Sq: () => null }, o: { _: () => [] }, F: 'titles', O: { W: 'Empty' },
    U: { m: { Section: 'NativeSection' } }, X: 'Search', eh: 'Row',
    K: { useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
      useState: () => ['', () => {}], useDeferredValue: value => value,
      useMemo: (fn, dependencies) => {
        const index = memoIndex++, previous = memos[index];
        if (previous && dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return previous.value;
        const value = fn(); memos[index] = { dependencies, value }; return value;
      } }
  };
  vm.runInNewContext(transform(bytes, definition).toString(), sandbox);
  // The upstream derived-list hook is exercised separately. Hold this list
  // stable so grouping can update only through the new cache invalidation.
  sandbox.ec = () => entries;
  const render = () => { memoIndex = 0; return sandbox.module.exports.menu({ localConversations: locals, onClose: close }); };
  const walk = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(walk) : [node, ...walk(node.props?.children)];
  const first = render();
  assert.equal(render(), first);
  assert.equal(walk(first).filter(node => node.props?.item).length, 2);
  scope.groupChatsByProject = true;
  const grouped = render();
  assert.deepEqual(walk(grouped).filter(node => node.type === 'section').map(node => node.props['aria-label']), ['/a', '/b']);
  const rows = walk(grouped).filter(node => node.props?.item);
  assert.deepEqual(rows.map(node => node.props.item), Array.from(entries));
  assert.ok(rows.every(node => node.props.onClose === close && node.props.onActiveArchiveStart === archive));
  scope.groupChatsByProject = false;
  assert.equal(walk(render()).filter(node => node.type === 'section').length, 0);
  assert.equal(entries.length, 2);
  assert.throws(() => headerDefinition(Buffer.from(bytes.toString().replace('_.map(e)', '_.map(other)'))));
});
