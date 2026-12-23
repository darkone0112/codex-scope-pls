'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parse, nodes, match, matches, expression: expr, statement: stmt, one, identifier: id, edit } = require('./structure');
const { sha256, transform } = require('./integrity');

function helper(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\nmodule\.exports = [^\n]+;\n$/, '\n');
}
const scopeSource = helper('viewScope.js');
const visibleSource = helper('viewVisibility.js');
const historySource = visibleSource + helper('historyPresentation.js') + helper('historyGroups.js');
const scopeName = 'codexScopePlsScope';
function text(source, node) { return source.slice(node.start, node.end); }
function insertion(start, value) { return { start, end: start, text: value }; }
function replacement(node, value) { return { start: node.start, end: node.end, text: value }; }
function point(source, node, name, edits, prefix = '') {
  // Injected helpers use these globals. Never let a renamed vendor binding
  // silently shadow them at the insertion site.
  const reserved = new Set(['document', 'window', 'require', 'process', 'JSON', 'Map', 'Set']);
  const bindings = nodes(node, child => child.type === 'VariableDeclarator' || /Function/.test(child.type) || child.type === 'CatchClause');
  const patterns = bindings.flatMap(binding => binding.type === 'VariableDeclarator' ? [binding.id]
    : binding.type === 'CatchClause' ? [binding.param] : [binding.id, ...(binding.params || [])]).filter(Boolean);
  if (patterns.some(pattern => nodes(pattern, child => child.type === 'Identifier' && reserved.has(child.name)).length)) {
    throw new Error('Unrecognized Codex structure: helper global is shadowed');
  }
  return { name, before: text(source, node), after: prefix + edit(source, node, edits) };
}
function sourceTree(bytes) {
  const source = bytes.toString('utf8');
  if (!Buffer.from(source).equals(bytes) || /codexScopePls|codex-scope-pls/.test(source)) {
    throw new Error('Unknown, conflicting or partially patched Codex target');
  }
  return { source, tree: parse(source) };
}
function definition(bytes, points) {
  const result = { originalHash: sha256(bytes), points, previousPatchedHashes: [] };
  const patched = transform(bytes, result);
  parse(patched.toString('utf8'));
  result.currentPatchedHashes = [sha256(patched)];
  return result;
}
function functionWithProps(tree, props, accept = () => true) {
  return one(nodes(tree, node => node.type === 'FunctionDeclaration' && node.params.length === 1 &&
    nodes(node.body, child => child.type === 'VariableDeclarator' && child.id.type === 'ObjectPattern' &&
      props.every(name => child.id.properties.some(property => property.key?.name === name)), true).length === 1 && accept(node)), props.join('/'));
}
function propertyBinding(fn, name) {
  return id(one(nodes(fn.body, node => node.type === 'Property' && node.key.name === name && node.value.type === 'Identifier', true), name).value);
}
function cacheInfo(fn) {
  const { captures } = one(matches(fn.body, stmt('let $cache=(0,$runtime.c)($size);').declarations[0], true), 'component cache');
  if (!Number.isInteger(captures.$size.value) || captures.$size.value < 1) throw new Error('Invalid component cache size');
  const cache = id(captures.$cache);
  const accesses = nodes(fn.body, node => node.type === 'MemberExpression' && node.object.name === cache && node.computed, true);
  if (accesses.some(node => !Number.isInteger(node.property.value) || node.property.value < 0 || node.property.value >= captures.$size.value)) {
    throw new Error('Unrecognized component cache access');
  }
  return { cache, size: captures.$size, next: captures.$size.value };
}
function reactNamespace(fn) {
  const call = one(matches(fn.body, expr('(0,$react.useState)($initial)'), true), 'React state hook');
  return id(call.captures.$react);
}
function subscription(fn, react) {
  return insertion(fn.body.start + 1, `\n${historySource}\nconst ${scopeName}=codexScopePlsUseViewScope(${react},document,window);\n`);
}

function hostDefinition(bytes) {
  const { source, tree } = sourceTree(bytes);
  const method = name => one(nodes(tree, node => node.type === 'MethodDefinition' && node.key.name === name &&
    !node.static && !node.computed && node.kind === 'method'), name);
  const meta = method('webviewMetaTags');
  if (meta.value.async || meta.value.generator || !nodes(meta.value.body, node => node.type === 'ReturnStatement', true).length) {
    throw new Error('Unrecognized webview metadata interface');
  }
  // Own HTML escaping removes the dependency on a vendor minified helper.
  const tag = '`<meta name="codex-scope-pls-view" content="${JSON.stringify(codexScopePlsViewScope(require("vscode"))).replace(/[&<>\"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;"})[c])}">`';
  // Keep vendor control flow intact. Metadata is an HTML string interface, not
  // a particular array initialization or HTML-escape helper implementation.
  const original = source.slice(meta.value.body.start + 1, meta.value.body.end - 1);
  const points = [point(source, meta, 'workspace metadata', [replacement(meta.value.body,
    `{\n${scopeSource}\nconst codexScopePlsOriginal=(()=>{${original}})();return typeof codexScopePlsOriginal==="string"?${tag}+codexScopePlsOriginal:codexScopePlsOriginal;}`)])];
  let native;
  try { native = nativePickerPoint(source, tree); }
  catch { /* Optional picker additions must not prevent safe sidebar filtering. */ }
  if (native) points.push(native);
  const initialize = method('initializeWebview');
  const { webview, onDispose } = webviewInitialization(initialize.value);
  points.push(point(source, initialize, 'live preferences', [insertion(initialize.value.body.start + 1,
    `\n${scopeSource}${helper('viewUpdates.js')}\nconst codexScopePlsUpdates=codexScopePlsSubscribeView(require("vscode"),${webview},${onDispose});this.subscriptions.push(codexScopePlsUpdates,codexScopePlsUpdates.viewDisposal);\n`)]));
  return { ...definition(bytes, points), nativeSessionDisplay: native ? 'filtered' : 'stock' };
}

function webviewInitialization(fn) {
  const params = fn.params, first = params[0];
  if (fn.async && !fn.generator && first?.type === 'Identifier') {
    // Newer Codex passes the panel/view itself. Identify its named interface
    // independently of local aliases, declaration order or extra parameters.
    const properties = new Set(nodes(fn.body, node => node.type === 'MemberExpression' &&
      !node.computed && node.object.name === first.name, true).map(node => node.property.name));
    for (const binding of nodes(fn.body, node => node.type === 'VariableDeclarator' &&
      node.init?.type === 'Identifier' && node.init.name === first.name && node.id.type === 'ObjectPattern', true)) {
      for (const property of binding.id.properties) if (!property.computed) properties.add(property.key?.name);
    }
    if (properties.has('webview') && properties.has('onDidDispose')) {
      return { webview: `${first.name}.webview`, onDispose: `codexScopePlsDispose=>${first.name}.onDidDispose(codexScopePlsDispose)` };
    }
    // Older releases pass webview, role and disposal event separately.
    if (params.length >= 3 && params.slice(0, 3).every(param => param.type === 'Identifier')) {
      return { webview: id(first), onDispose: id(params[2]) };
    }
  }
  throw new Error('Unrecognized webview initialization interface');
}

function nativePickerPoint(source, tree) {
  const candidates = [];
  for (const body of nodes(tree, node => node.type === 'ClassBody')) {
    const roots = body.body.filter(node => node.type === 'MethodDefinition' && node.key.name === 'provideChatSessionItems');
    const names = new Set(['provideChatSessionItems']);
    for (const root of roots) for (const call of nodes(root.value.body, node => node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' && node.callee.object.type === 'ThisExpression')) names.add(call.callee.property.name);
    if (!roots.length) continue;
    for (const method of body.body.filter(node => node.type === 'MethodDefinition' && !node.static && !node.computed && names.has(node.key.name))) {
      const returns = nodes(method.value.body, node => node.type === 'ReturnStatement', true);
      for (const statement of returns) {
        const map = statement.argument, callback = map?.arguments?.[0], data = map?.callee?.object;
        if (map?.type !== 'CallExpression' || map.callee.type !== 'MemberExpression' || map.callee.property.name !== 'map' ||
          data?.type !== 'MemberExpression' || data.property.name !== 'data' || !['ArrowFunctionExpression', 'FunctionExpression'].includes(callback?.type)) continue;
        const projected = callback.body.type === 'ObjectExpression' ? [callback.body] :
          nodes(callback.body, node => node.type === 'ReturnStatement', true).map(node => node.argument);
        if (!projected.some(object => object?.type === 'ObjectExpression' && object.properties.some(p => p.key?.name === 'summary') &&
          object.properties.some(p => p.key?.name === 'item' && p.value.type === 'CallExpression' &&
            p.value.callee.type === 'MemberExpression' && p.value.callee.object.type === 'ThisExpression' && p.value.callee.property.name === 'toChatSessionItem'))) continue;
        candidates.push({ method, data });
      }
    }
  }
  // The picker is supplementary. Unknown or ambiguous picker code stays stock;
  // its loader implementation must never disable the required sidebar filter.
  if (candidates.length !== 1) return null;
  const { method, data } = candidates[0];
  return point(source, method, 'native session display', [
    insertion(method.value.body.start + 1, `\n${scopeSource}${visibleSource}\nconst ${scopeName}=codexScopePlsViewScope(require("vscode"));\n`),
    replacement(data, `${text(source, data)}.filter(codexScopePlsRow=>codexScopePlsVisible({kind:"local"},codexScopePlsRow,${scopeName}))`)
  ]);
}

// Recognize display interfaces; preserve vendor internals and validate only the
// bindings needed by our additions.
const rowPattern = stmt('switch($entry.kind){case`remote`:{let $r;return $cache[$s0]!==$entry||$cache[$s1]!==$remote?($r=$remote($entry),$cache[$s0]=$entry,$cache[$s1]=$remote,$cache[$s2]=$r):$r=$cache[$s2],$r}case`local`:{let $l;return $cache[$s3]!==$entry||$cache[$s4]!==$local?($l=$local($entry),$cache[$s3]=$entry,$cache[$s4]=$local,$cache[$s5]=$l):$l=$cache[$s5],$l}}');
const localRowReturn = stmt('return $cache[$s0]!==$entry||$cache[$s1]!==$render?($result=$render($entry),$cache[$s0]=$entry,$cache[$s1]=$render,$cache[$s2]=$result):$result=$cache[$s2],$result;');
const localRowRenderFirstReturn = stmt('return $cache[$s0]!==$render||$cache[$s1]!==$entry?($result=$render($entry),$cache[$s0]=$render,$cache[$s1]=$entry,$cache[$s2]=$result):$result=$cache[$s2],$result;');
function notificationDefinition(bytes) {
  const { source, tree } = sourceTree(bytes);
  const parser = one(nodes(tree, node => node.type === 'FunctionDeclaration' && !node.async && !node.generator &&
    node.params.length === 2 && node.params.every(param => param.type === 'Identifier')).filter(fn => {
    const [event, view] = fn.params.map(id);
    return matches(fn.body, expr(`${event}.data`), true).length > 0 && matches(fn.body, expr(`${view}.location.origin`), true).length > 0 &&
      nodes(fn.body, node => node.type === 'Property' && node.key?.name === 'type' &&
        (node.value.value === 'chunked-message-ack' || node.value.quasis?.[0]?.value.cooked === 'chunked-message-ack')).length === 1;
  }), 'webview message parser interface');
  const [event, view] = parser.params.map(id);
  const original = source.slice(parser.body.start + 1, parser.body.end - 1);
  // Let the stock parser finish ALL origin, chunk and type checks first. Only
  // consume our accepted message; additionally enforce our own same-origin rule.
  const points = [point(source, parser, 'display preference notification', [replacement(parser.body,
    `{const codexScopePlsMessage=(()=>{${original}})();\n${visibleSource}${helper('viewNotification.js')}\nif(${event}.origin===${view}.location.origin&&codexScopePlsMessage!=null&&codexScopePlsAcceptViewScope(codexScopePlsMessage,document,${view}))return null;return codexScopePlsMessage;}`)])];
  return definition(bytes, points);
}
function rowDefinition(bytes) {
  const { source, tree } = sourceTree(bytes);
  const switched = matches(tree, rowPattern);
  const local = nodes(tree, node => node.type === 'FunctionDeclaration').flatMap(fn => {
    const terminal = fn.body.body.at(-1), captures = match(localRowReturn, terminal) || match(localRowRenderFirstReturn, terminal);
    if (!captures) return [];
    const entry = id(captures.$entry);
    const override = nodes(fn.body, node => node.type === 'VariableDeclarator' && node.id.name === entry &&
      match(expr('$rename.pendingEntry??$original'), node.init), true);
    const original = override.length === 1 ? id(override[0].init.right) : entry;
    const props = nodes(fn.body, node => node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' &&
      node.id.properties.some(property => property.key?.name === 'entry' && property.value.name === original), true);
    if (props.length !== 1 || matches(fn.body, expr(`${original}.conversationId`), true).length < 1 ||
      matches(fn.body, expr(`${original}.summary??null`), true).length !== 1) return [];
    return [{ fn, terminal, captures, override: override.length === 1 }];
  });
  one([...switched, ...local], 'final row boundary');
  if (local.length) {
    const { fn, terminal, captures } = local[0], entry = id(captures.$entry);
    const cache = cacheInfo(fn);
    const slots = [captures.$s0, captures.$s1, captures.$s2].map(node => node.value);
    if (cache.cache !== id(captures.$cache) || !slots.every((slot, i) => Number.isInteger(slot) && slot === slots[0] + i) ||
      slots[0] < 0 || slots[2] >= cache.size.value) throw new Error('Invalid local row cache boundary');
    if (local[0].override) {
      // Inline rename can substitute the displayed entry. Scope the effective
      // entry at the final render boundary, after every vendor hook has run.
      return definition(bytes, [point(source, fn, 'final effective local row display', [insertion(terminal.start,
        `\n${visibleSource}\nif(!codexScopePlsVisible({kind:"local",conversationId:${entry}.conversationId},${entry}.summary??null,codexScopePlsReadViewScope(document)))return null;\n`)])]);
    }
    const fallback = one(matches(fn.body, expr(`${entry}.summary??null`), true), 'local row summary');
    const binding = one(nodes(fn.body, node => node.type === 'VariableDeclarator' && node.init === fallback.node, true), 'local summary binding');
    const resolved = matches(fn.body, expr(`$store($selector,$key)??${id(binding.id)}`), true);
    let summary = binding;
    if (resolved.length === 1) summary = one(nodes(fn.body, node => node.type === 'VariableDeclarator' && node.init === resolved[0].node, true), 'resolved local summary binding');
    else {
      // Some releases now render entry.summary directly. Follow the rendered
      // data instead of requiring a particular selector/helper call chain.
      const renderers = nodes(fn.body, node => ['FunctionExpression', 'ArrowFunctionExpression'].includes(node.type) &&
        node.params.length === 1 && node.params[0].type === 'Identifier').filter(render => {
        const data = matches(render.body, expr(`${id(render.params[0])}.summary??null`), true);
        if (data.length !== 1) return false;
        const bound = nodes(render.body, node => node.type === 'VariableDeclarator' && node.init === data[0].node, true);
        return bound.length === 1 && nodes(render.body, node => node.type === 'Property' && node.key?.name === 'threadSummary' &&
          node.value.name === id(bound[0].id), true).length === 1;
      });
      one(renderers, 'rendered local summary');
      if (resolved.length > 1) throw new Error('Ambiguous local summary lookup');
    }
    if (summary.end >= terminal.start) throw new Error('Summary is unavailable at local row boundary');
    return definition(bytes, [point(source, fn, 'final local row display', [insertion(terminal.start,
      `\n${visibleSource}\nif(!codexScopePlsVisible({kind:"local",conversationId:${entry}.conversationId},${id(summary.id)},codexScopePlsReadViewScope(document)))return null;\n`)])]);
  }
  const row = switched[0];
  const entry = id(row.captures.$entry);
  const slots = Array.from({ length: 6 }, (_, index) => row.captures[`$s${index}`].value);
  if (!slots.every((value, index) => Number.isInteger(value) && value === slots[0] + index)) throw new Error('Unrecognized final row cache slots');
  const fn = one(nodes(tree, node => node.type === 'FunctionDeclaration' && node.body.body.at(-1) === row.node), 'final row component');
  const cache = cacheInfo(fn);
  if (cache.cache !== id(row.captures.$cache) || slots[0] < 0 || slots[5] >= cache.size.value) throw new Error('Final row cache is outside its allocation');
  const fallback = one(matches(fn.body, expr(`${entry}.kind===\`local\`?${entry}.summary??null:null`), true), 'row summary fallback');
  const declaration = one(nodes(fn.body, node => node.type === 'VariableDeclarator' && node.init === fallback.node, true), 'summary binding');
  const resolved = one(matches(fn.body, expr(`$store($selector,$key)??${id(declaration.id)}`), true), 'resolved row summary');
  const summary = one(nodes(fn.body, node => node.type === 'VariableDeclarator' && node.init === resolved.node, true), 'resolved summary binding');
  if (summary.end >= row.node.start) throw new Error('Summary is unavailable at row boundary');
  return definition(bytes, [point(source, fn, 'final row display', [insertion(row.node.start,
    `\n${visibleSource}\nif(!codexScopePlsVisible(${entry},${id(summary.id)},codexScopePlsReadViewScope(document)))return null;\n`)])]);
}
function combineDefinitions(bytes, definitions) {
  return definition(bytes, definitions.flatMap(item => item.points));
}
function appDefinition(bytes) {
  return combineDefinitions(bytes, [notificationDefinition(bytes), rowDefinition(bytes)]);
}

const mergedPatternSource = 'function $merge($tasks,$locals,$env){let $worktrees=$getWorktrees(),$pending=$atom($pendingAtom),$ids=(0,$react.useMemo)(()=>$locals.map($row=>$row.id),[$locals]),$clients=$select($clientAtom,$ids),$background=$getBackground(),$memo=(0,$react.useRef)(new Map);return(0,$react.useMemo)(()=>{let $entries=$reconcile($derive({tasks:$tasks,localConversations:$locals,pendingWorktrees:$worktrees,pendingThreadStarts:$pending,envForFilter:$env,threadSortKey:$sort,isBackgroundSubagentsEnabled:$background,clientThreadIdsByConversationId:$clients}),$memo.current);return $memo.current=new Map($entries.map($entry=>[$entry.key,$entry])),$entries},[$tasks,$env,$clients,$background,$locals,$worktrees,$pending])}';
const mergedPattern = stmt(mergedPatternSource);
const localMergedPattern = stmt('function $merge($locals){let $worktrees=$getWorktrees(),$pending=$atom($pendingAtom),$ids=(0,$react.useMemo)(()=>$locals.map($row=>$row.conversationId),[$locals]),$clients=$select($clientAtom,$ids),$background=$getBackground(),$memo=(0,$react.useRef)(new Map);return(0,$react.useMemo)(()=>{let $entries=$reconcile($derive({localConversations:$locals,pendingWorktrees:$worktrees,pendingThreadStarts:$pending,threadSortKey:$sort,isBackgroundSubagentsEnabled:$background,clientThreadIdsByConversationId:$clients}),$memo.current);return $memo.current=new Map($entries.map($entry=>[$entry.key,$entry])),$entries},[$clients,$background,$locals,$worktrees,$pending])}');

function cacheGuard(fn, node, cache, edits, source) {
  const conditional = nodes(fn.body, candidate => candidate.type === 'ConditionalExpression' &&
    candidate.consequent.start <= node.start && candidate.consequent.end >= node.end &&
    match(expr(`$rendered=${cache.cache}[$slot]`), candidate.alternate) && candidate.consequent.type === 'SequenceExpression', true);
  const statements = nodes(fn.body, candidate => candidate.type === 'IfStatement' &&
    candidate.consequent.type === 'BlockStatement' && candidate.consequent.start <= node.start &&
    candidate.consequent.end >= node.end && candidate.alternate?.type === 'ExpressionStatement' &&
    match(expr(`$rendered=${cache.cache}[$slot]`), candidate.alternate.expression), true);
  const branch = one([...conditional, ...statements], 'render cache branch');
  const slot = cache.next++;
  edits.push(replacement(branch.test, `(${text(source, branch.test)})||${cache.cache}[${slot}]!==${scopeName}`));
  if (branch.type === 'IfStatement') {
    edits.push(insertion(branch.consequent.end - 1, `;${cache.cache}[${slot}]=${scopeName};`));
    return;
  }
  const rendered = id(branch.alternate.left);
  edits.push(insertion(branch.consequent.end, `,${cache.cache}[${slot}]=${scopeName},${rendered}`));
}

function headerDefinition(bytes) {
  const { source, tree } = sourceTree(bytes);
  const mergedVariants = ['id', 'conversationId'].flatMap(key =>
    matches(tree, key === 'id' ? mergedPattern : stmt(mergedPatternSource.replace('$row.id', '$row.conversationId')))
      .map(found => ({ ...found, conversationKey: key })));
  const local = matches(tree, localMergedPattern);
  if (!local.length && !mergedVariants.length) {
    const projected = projectedHistoryHook(tree);
    if (projected) return localHeaderDefinition(bytes, source, tree, projected);
  }
  if (local.length) {
    one([...mergedVariants, ...local], 'derived history hook');
    return localHeaderDefinition(bytes, source, tree, local[0]);
  }
  const merged = one(mergedVariants, 'derived history hook');
  const react = id(merged.captures.$react), mergeName = id(merged.captures.$merge);
  const memo = merged.node.body.body.at(-1).argument;
  const output = memo.arguments[0].body.body.at(-1).argument.expressions.at(-1);
  const dependencies = memo.arguments[1];
  const points = [point(source, merged.node, 'history before preview and counts', [
    subscription(merged.node, react),
    replacement(output, `codexScopePlsHistoryEntries(${text(source, output)},${scopeName})`),
    insertion(dependencies.end - 1, `,${scopeName}`)
  ])];
  const menu = functionWithProps(tree, ['cloudtasksQuery', 'localConversations', 'onClose', 'autoFocusSearch', 'showFilters']);
  const locals = propertyBinding(menu, 'localConversations'), cloud = propertyBinding(menu, 'cloudtasksQuery');
  const list = one(matches(menu.body, expr(`${mergeName}(${cloud}.data,${locals},$env)`), true), 'history menu source');
  const listDeclaration = one(nodes(menu.body, node => node.type === 'VariableDeclarator' && node.init === list.node, true), 'menu list binding');
  const declarationList = one(nodes(menu.body, node => node.type === 'VariableDeclaration' && node.declarations.includes(listDeclaration), true), 'menu list declaration');
  const localList = declarationList.declarations[declarationList.declarations.indexOf(listDeclaration) - 1];
  if (!localList || !match(expr(`${locals}.filter($predicate)`), localList.init)) throw new Error('Unrecognized local history source');
  const menuEdits = [subscription(menu, reactNamespace(menu)), replacement(localList.init,
    `codexScopePlsHistoryConversations(${locals},${scopeName}).filter(${text(source, localList.init.arguments[0])})`)];
  const cache = cacheInfo(menu);
  const key = merged.conversationKey;
  const recent = key === 'id'
    ? '$row.kind===`local`&&$active===($row.pendingThreadStart?.clientThreadId??$row.conversation?.id)'
    : '$row.kind===`remote`?$remoteActive===$row.task.id:$active===($row.pendingThreadStart?.clientThreadId??$row.conversation?.conversationId)';
  const maps = [
    expr(`$rows.map($row=>(0,$jsx.jsx)($component,{item:$row,isActive:${recent},onClose:$close,onActiveArchiveStart:$archive},$row.key))`),
    expr(`$rows.map($row=>(0,$jsx.jsx)($component,{conversationId:$row.${key},hostId:$row.hostId,updatedAt:$row.recencyAt??$row.updatedAt,isActive:$active===$row.${key},onClose:$close,onActiveArchiveStart:$archive},$row.${key}))`)
  ];
  for (const [index, pattern] of maps.entries()) {
    const found = one(matches(menu.body, pattern, true), 'history row map');
    menuEdits.push(replacement(found.node, `codexScopePlsGroupHistoryRows(${id(found.captures.$rows)},${text(source, found.node)},${id(found.captures.$jsx)},${scopeName})`));
    if (index === 0) cacheGuard(menu, found.node, cache, menuEdits, source);
  }
  menuEdits.push(replacement(cache.size, String(cache.next)));
  points.push(point(source, menu, 'history menu and grouping', menuEdits));

  const progress = one(nodes(tree, node => node.type === 'FunctionDeclaration' &&
    nodes(node.body, item => item.type === 'Property' && item.key.name === 'id' &&
      (item.value.value === 'codex.recentTasksMenu.count' || item.value.quasis?.[0]?.value.cooked === 'codex.recentTasksMenu.count'), true).length === 1), 'progress count component');
  const count = one(matches(progress.body, expr('$cloud.length+$local.length'), true), 'progress count');
  let localCount = `codexScopePlsHistoryConversations(${id(count.captures.$local)},${scopeName}).length`;
  if (merged.conversationKey === 'conversationId') {
    const data = one(nodes(progress.body, node => node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' &&
      node.id.properties.some(property => property.key?.name === 'data'), true), 'progress source conversations');
    const sourceRows = id(one(data.id.properties.filter(property => property.key?.name === 'data'), 'progress data binding').value);
    const projectionPattern = stmt('function $project($conversation){return{hostId:$conversation.hostId,threadId:$conversation.conversationId}}');
    const projection = one(matches(progress.body, expr('$keys=$locals.map($project)'), true).filter(found =>
      nodes(tree, node => node.type === 'FunctionDeclaration' && node.id.name === id(found.captures.$project) &&
        match(projectionPattern, node)).length === 1), 'progress identity projection');
    one(nodes(progress.body, node => node.type === 'VariableDeclarator' &&
      node.id.name === id(projection.captures.$locals) && match(expr(`(${sourceRows}??[]).filter($predicate)`), node.init), true), 'progress local source');
    one(nodes(progress.body, node => node.type === 'VariableDeclarator' && node.id.name === id(count.captures.$local) &&
      node.init?.type === 'CallExpression' && node.init.arguments.length === 2 &&
      node.init.arguments[1].name === id(projection.captures.$keys), true), 'progress identity count');
    localCount = `codexScopePlsHistoryInProgress(${id(count.captures.$local)},${sourceRows},${scopeName}).length`;
  }
  points.push(point(source, progress, 'visible progress count', [subscription(progress, reactNamespace(progress)), replacement(count.node,
    `(${scopeName}==null||${scopeName}.showCloudChats?${id(count.captures.$cloud)}.length:0)+${localCount}`)]));

  points.push(inlineHistoryPoint(source, tree, react, ['mergedTasks', 'tasksQuery']));
  return definition(bytes, points);
}
function projectedHistoryHook(tree) {
  const found = nodes(tree, node => node.type === 'FunctionDeclaration' && node.params.length === 1 &&
    node.params[0].type === 'Identifier').flatMap(fn => {
    const returned = fn.body.body.at(-1);
    if (returned?.type !== 'ReturnStatement') return [];
    const captures = match(expr('(0,$react.useMemo)($derive,$dependencies)'), returned.argument);
    if (!captures || captures.$derive.type !== 'ArrowFunctionExpression' || captures.$dependencies.type !== 'ArrayExpression') return [];
    const callback = captures.$derive, terminal = callback.body.body?.at(-1)?.argument;
    if (terminal?.type !== 'SequenceExpression' || terminal.expressions.at(-1).type !== 'Identifier') return [];
    const rows = id(terminal.expressions.at(-1));
    if (matches(callback.body, expr(`$ref.current=new Map(${rows}.map($entry=>[$entry.key,$entry]))`)).length !== 1) return [];
    const projection = nodes(callback.body, node => node.type === 'ObjectExpression' &&
      ['localConversations', 'pendingWorktrees', 'pendingThreadStarts', 'threadSortKey', 'clientThreadIdsByConversationId']
        .every(key => node.properties.some(property => property.key?.name === key)));
    if (projection.length !== 1 || !projection[0].properties.some(property => property.key?.name === 'localConversations' &&
      property.value.name === fn.params[0].name)) return [];
    return [{ node: fn, captures: { $react: captures.$react, $merge: fn.id } }];
  });
  return found.length ? one(found, 'projected history hook') : null;
}
function inlineHistoryPoint(source, tree, react, props) {
  const inline = functionWithProps(tree, props, fn => matches(fn.body, expr('$rows=$preview.map($callback)'), true)
    .some(found => found.captures.$callback.type === 'Identifier'));
  const rendered = one(matches(inline.body, expr('$rows=$preview.map($callback)'), true), 'inline row map');
  id(rendered.captures.$callback);
  const branch = one(nodes(inline.body, node => node.type === 'IfStatement' && node.consequent.start <= rendered.node.start &&
    node.consequent.end >= rendered.node.end && node.alternate?.type === 'ExpressionStatement', true), 'inline row cache');
  const jsx = one([...new Set(matches(inline.body, expr('(0,$jsx.jsxs)(`div`,$props)'), true)
    .map(found => id(found.captures.$jsx)))], 'inline render namespace');
  const inlineEdits = [subscription(inline, 'codexScopePlsInlineReact()'), insertion(branch.end,
    `;${id(rendered.captures.$rows)}=codexScopePlsGroupHistoryRows(${id(rendered.captures.$preview)},${id(rendered.captures.$rows)},${jsx},${scopeName});`)];
  return point(source, inline, 'inline folder sections', inlineEdits, `function codexScopePlsInlineReact(){return ${react}}\n`);
}
function localHeaderDefinition(bytes, source, tree, merged) {
  const react = id(merged.captures.$react), mergeName = id(merged.captures.$merge);
  const memo = merged.node.body.body.at(-1).argument;
  const output = memo.arguments[0].body.body.at(-1).argument.expressions.at(-1);
  const points = [point(source, merged.node, 'local history before preview and counts', [
    subscription(merged.node, react), replacement(output, `codexScopePlsHistoryEntries(${text(source, output)},${scopeName})`),
    insertion(memo.arguments[1].end - 1, `,${scopeName}`)
  ])];
  const menu = functionWithProps(tree, ['localConversations', 'onClose', 'autoFocusSearch']);
  const locals = propertyBinding(menu, 'localConversations');
  one(matches(menu.body, expr(`${mergeName}(${locals})`), true), 'local menu history source');
  const callbacks = ['$row.kind===`local`', '`local`===$row.kind'].map(kind =>
    `$row=>(0,$jsx.jsx)($component,{item:$row,isActive:${kind}&&$active===($row.pendingThreadStart?.clientThreadId??$row.conversation?.conversationId),onClose:$close,onActiveArchiveStart:$archive},$row.key)`);
  const inline = callbacks.flatMap(callback => matches(menu.body, expr(`$rows.map(${callback})`), true));
  let rows;
  if (inline.length) rows = one(inline, 'local menu row map');
  else {
    // Compiler updates can cache the row callback separately from its map.
    // Follow that binding while preserving both native cache branches.
    const renderer = one(callbacks.flatMap(callback => matches(menu.body, expr(callback), true)), 'local menu row callback');
    const assigned = one(nodes(menu.body, node => node.type === 'AssignmentExpression' &&
      node.right === renderer.node && node.left.type === 'Identifier', true), 'local menu callback binding');
    const mapped = one(matches(menu.body, expr(`$rows.map(${id(assigned.left)})`), true), 'cached local menu row map');
    rows = { ...mapped, captures: { ...mapped.captures, $jsx: renderer.captures.$jsx } };
  }
  const cache = cacheInfo(menu), edits = [subscription(menu, reactNamespace(menu))];
  edits.push(replacement(rows.node, `codexScopePlsGroupHistoryRows(${id(rows.captures.$rows)},${text(source, rows.node)},${id(rows.captures.$jsx)},${scopeName})`));
  cacheGuard(menu, rows.node, cache, edits, source);
  edits.push(replacement(cache.size, String(cache.next)));
  points.push(point(source, menu, 'local history menu and grouping', edits));

  const progress = one(nodes(tree, node => node.type === 'FunctionDeclaration' &&
    nodes(node.body, item => item.type === 'Property' && item.key.name === 'id' &&
      (item.value.value === 'codex.recentTasksMenu.count' || item.value.quasis?.[0]?.value.cooked === 'codex.recentTasksMenu.count'), true).length === 1), 'local progress component');
  const count = one(matches(progress.body, expr('$query($atom,$keys).length'), true), 'local progress count');
  const data = one(nodes(progress.body, node => node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' &&
    node.id.properties.some(property => property.key?.name === 'data'), true), 'local progress summaries');
  const summaries = id(one(data.id.properties.filter(property => property.key?.name === 'data'), 'local progress data binding').value);
  const projector = stmt('function $project($conversation){return{hostId:$conversation.hostId,threadId:$conversation.conversationId}}');
  const projection = one(matches(progress.body, expr(`${id(count.captures.$keys)}=$locals.map($project)`), true).filter(found =>
    nodes(tree, node => node.type === 'FunctionDeclaration' && node.id.name === id(found.captures.$project) && match(projector, node)).length === 1), 'local progress identity projection');
  // The projection source is a memoized alias of (loaded summaries ?? []).
  const filtered = one(nodes(progress.body, node => node.type === 'VariableDeclarator' && node.id.name === id(projection.captures.$locals) &&
    match(expr('$source.filter($predicate)'), node.init), true), 'local progress source filter');
  const alias = id(filtered.init.callee.object);
  one(matches(progress.body, expr(`${alias}=${summaries}??[]`), true), 'loaded progress summaries');
  points.push(point(source, progress, 'visible local progress count', [subscription(progress, reactNamespace(progress)),
    replacement(count.node, `codexScopePlsHistoryInProgress(${text(source, count.node.object)},${summaries}??[],${scopeName}).length`)]));
  points.push(inlineHistoryPoint(source, tree, react, ['mergedTasks']));
  return definition(bytes, points);
}
module.exports = { hostDefinition, appDefinition, notificationDefinition, rowDefinition, headerDefinition, combineDefinitions };
