'use strict';
const { nodes } = require('./structure');

function moduleFactories(tree) {
  const registryNames = new Set(['__webpack_modules__', ...nodes(tree, node => node.type === 'AssignmentExpression' &&
    node.left.type === 'MemberExpression' && !node.left.computed && node.left.property.name === 'm' &&
    node.right.type === 'Identifier').map(node => node.right.name)]);
  return nodes(tree, node => node.type === 'VariableDeclarator' && registryNames.has(node.id.name) &&
    node.init?.type === 'ObjectExpression').flatMap(registry => registry.init.properties)
    .filter(property => property.type === 'Property' && !property.computed && property.value.type === 'FunctionExpression')
    .map(property => ({ id: property.key.name ?? property.key.value, factory: property.value }));
}

function roleModuleId(tree, source, definition) {
  const positions = definition.points.map(point => source.indexOf(point.before));
  const factories = moduleFactories(tree).filter(({ factory }) => positions.every((position, index) =>
    position >= factory.body.start && position + definition.points[index].before.length <= factory.body.end));
  return factories.length === 1 ? factories[0].id : undefined;
}

// Rspack exposes a local chunk filename table and literal require.e(id) calls.
// Read those as data; never evaluate the runtime or a computed chunk request.
function chunkGraph(resolve) {
  let runtime;
  const pending = new Set();
  return (tree, from) => {
    const assignments = nodes(tree, node => node.type === 'AssignmentExpression' &&
      node.left.type === 'MemberExpression' && !node.left.computed);
    const tables = assignments.filter(node => node.left.property.name === 'u' &&
      node.right.type === 'ArrowFunctionExpression' && node.right.params.length === 1 &&
      node.right.params[0].type === 'Identifier' && node.right.body.type === 'TemplateLiteral');
    for (const table of tables) {
      const body = table.right.body, name = table.right.params[0].name;
      if (body.quasis.map(part => part.value.cooked).join('|') !== 'assets/async/|.|.js' ||
        body.expressions.length !== 2 || body.expressions[0].name !== name ||
        body.expressions[1].type !== 'MemberExpression' || !body.expressions[1].computed ||
        body.expressions[1].property.name !== name || body.expressions[1].object.type !== 'ObjectExpression') continue;
      if (runtime) throw new Error('Ambiguous webview chunk runtime');
      const paths = new Map();
      for (const property of body.expressions[1].object.properties) {
        const key = property.key?.value, hash = property.value?.value;
        if (property.type !== 'Property' || property.computed || !Number.isSafeInteger(key) || key < 0 ||
          typeof hash !== 'string' || !/^[a-f0-9]{8,64}$/.test(hash) || paths.has(key)) {
          throw new Error('Invalid webview chunk filename table');
        }
        paths.set(key, resolve(from, `../assets/async/${key}.${hash}.js`));
      }
      runtime = paths;
    }
    for (const { factory } of moduleFactories(tree)) {
      const loader = factory.params[2];
      if (loader?.type !== 'Identifier') continue;
      for (const call of nodes(factory.body, node => node.type === 'CallExpression' &&
        node.callee.type === 'MemberExpression' && !node.callee.computed &&
        node.callee.object.name === loader.name && node.callee.property.name === 'e')) {
        const key = call.arguments[0];
        if (call.arguments.length === 1 && key?.type === 'Literal' && Number.isSafeInteger(key.value) && key.value >= 0) pending.add(key.value);
      }
    }
    if (!runtime) return [];
    // CSS-only chunk IDs have no JavaScript filename and need no inspection.
    const paths = [...pending].filter(key => runtime.has(key)).map(key => runtime.get(key));
    pending.clear();
    return paths;
  };
}
module.exports = { chunkGraph, roleModuleId };
