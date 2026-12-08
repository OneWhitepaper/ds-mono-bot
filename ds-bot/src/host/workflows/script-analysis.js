const api = { step: ['shell', 'app', 'browser', 'file'], ask: ['ai', 'decide'], local: ['job'] }
const selectors = new Set(['app', 'tool', 'shell', 'where', 'account'])
const functionNodes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const lexicalNodes = new Set(['BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'ClassDeclaration', 'ClassExpression', 'StaticBlock'])

function scope(parent, variables = false) {
  const current = { parent, names: new Set(), variables: parent?.variables }
  if (variables) current.variables = current
  return current
}

function bind(pattern, names) {
  const pending = [pattern]
  while (pending.length) {
    const node = pending.pop()
    if (!node) continue
    switch (node.type) {
      case 'Identifier': names.add(node.name); break
      case 'RestElement': pending.push(node.argument); break
      case 'AssignmentPattern': pending.push(node.left); break
      case 'ArrayPattern': pending.push(...node.elements); break
      case 'ObjectPattern': pending.push(...node.properties.map(prop => prop.value ?? prop.argument)); break
    }
  }
}

function children(node) {
  const result = []
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) result.push(...value.filter(child => child?.type))
    else if (value?.type) result.push(value)
  }
  return result
}

function stringLiteral(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

function propertyName(node, computed) {
  return computed || node?.type === 'Literal' ? stringLiteral(node) : node?.name
}

// Unknown spreads and computed keys can replace a selector. A later literal can establish it again.
function literalInput(options) {
  if (options?.type !== 'ObjectExpression') return undefined
  const fields = new Map()
  for (const prop of options.properties) {
    const key = propertyName(prop.key, prop.computed)
    if (prop.type === 'SpreadElement' || (prop.computed && key === undefined)) { fields.clear(); continue }
    if (!selectors.has(key)) continue
    const value = stringLiteral(prop.value)
    if (value === undefined) fields.delete(key)
    else fields.set(key, value)
  }
  if (fields.size) return Object.fromEntries(fields)
}

function isLocal(name, current) {
  for (; current; current = current.parent) if (current.names.has(name)) return true
  return false
}

export function analyzeScript(script, blocked, globalNames) {
  for (const name of script.globals) {
    if (blocked.has(name) || !(globalNames.has(name) || Object.hasOwn(api, name) || name === 'args')) {
      return { error: `Workflow global ${name} is unavailable.` }
    }
  }

  const members = []
  const calls = new Map()
  const pending = [[script.ast, scope(null, true)]]
  // Resolve references after collecting declarations so hoisting and lexical shadowing apply to the entire scope.
  while (pending.length) {
    const [node, parent] = pending.pop()
    if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression') return { error: 'Workflow scripts cannot import modules.' }
    if (functionNodes.has(node.type)) {
      if (node.type === 'FunctionDeclaration') bind(node.id, parent.names)
      const parameters = scope(parent)
      bind(node.id, parameters.names)
      for (const param of node.params) { bind(param, parameters.names); pending.push([param, parameters]) }
      // Body-only var declarations cannot shadow names in parameter default expressions.
      pending.push([node.body, scope(parameters, true)])
      continue
    }
    if (node.type === 'ClassDeclaration') bind(node.id, parent.names)
    const current = lexicalNodes.has(node.type) ? scope(parent, node.type === 'StaticBlock') : parent
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') bind(node.id, current.names)
    if (node.type === 'CatchClause') bind(node.param, current.names)
    if (node.type === 'VariableDeclaration') {
      const names = (node.kind === 'var' ? current.variables : current).names
      for (const declaration of node.declarations) bind(declaration.id, names)
    }
    if (node.type === 'MemberExpression' && node.object.type === 'Identifier') members.push([node, current])
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') calls.set(node.callee, node)
    for (const child of children(node)) {
      pending.push([child, node.type === 'SwitchStatement' && child === node.discriminant ? parent : current])
    }
  }

  const capabilities = []
  for (const [member, current] of members.sort(([a], [b]) => a.start - b.start)) {
    const name = member.object.name
    const key = propertyName(member.property, member.computed)
    if (typeof key !== 'string' || isLocal(name, current)) continue
    if ((name === 'Math' && key === 'random') || (Object.hasOwn(api, name) && !api[name].includes(key))) {
      return { error: `Workflow capability ${name}.${key} is unavailable.` }
    }
    const call = calls.get(member)
    if (call && Object.hasOwn(api, name)) {
      const input = literalInput(call.arguments[1])
      capabilities.push({ kind: name + '.' + key, ...(input ? { input } : {}) })
    }
  }
  return { capabilities }
}
