import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))
const sameDeps = (a, b) => a?.length === b?.length && a?.every((value, index) => Object.is(value, b[index]))
const nodes = (tree, predicate, result = []) => {
  if (!tree || typeof tree !== 'object') return result
  if (predicate(tree)) result.push(tree)
  for (const child of tree.children ?? []) nodes(child, predicate, result)
  return result
}
const textOf = tree => tree == null || typeof tree === 'boolean' ? '' : typeof tree !== 'object' ? String(tree) : (tree.children ?? []).map(textOf).join('')
const byText = (tree, text) => nodes(tree, node => node.type === 'button' && textOf(node) === text)[0]
const byLabel = (tree, label) => nodes(tree, node => node.props['aria-label'] === label)[0]

async function load(rpc, globals = {}) {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/capability-center.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const states = [], refs = [], effects = [], pending = []
  let stateAt = 0, refAt = 0, effectAt = 0, writes = 0
  const react = {
    Fragment: 'fragment', Component: class {},
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createContext: value => ({ value }), useContext: context => context.value,
    useId: () => 'center-test', useSyncExternalStore: (_subscribe, get) => get(),
    useMemo: make => make(), useCallback: callback => callback,
    useState: initial => {
      const index = stateAt++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], value => { writes++; states[index] = typeof value === 'function' ? value(states[index]) : value }]
    },
    useRef: current => { const index = refAt++; return refs[index] ??= { current } },
    useEffect: (fn, deps) => {
      const index = effectAt++
      if (!effects[index] || !sameDeps(effects[index].deps, deps)) pending.push({ index, fn, deps })
    },
    useLayoutEffect: () => {},
  }
  const module = { exports: {} }
  const calls = []
  runInNewContext(bundled.outputFiles[0].text, {
    module, exports: module.exports, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, console, ...globals,
    require: name => ({ react, 'react-dom': { createPortal: node => node }, '@deepseek-ai/dsh-client-ui-primitives': {} })[name],
    fetch: async (_path, init) => {
      const { endpoint, payload } = JSON.parse(init.body)
      calls.push({ endpoint, payload })
      try {
        const value = await rpc(endpoint, payload)
        return { ok: true, json: async () => ({ ok: true, value }) }
      }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: error.message } }) } }
    },
  })
  return {
    ...module.exports, calls, get writes() { return writes },
    render(props) {
      stateAt = refAt = effectAt = 0
      return module.exports.CapabilityCenter({ roster: { capabilities: [], bots: [] }, actions: {}, run: promise => promise, ...props })
    },
    effects() {
      for (const { index, fn, deps } of pending.splice(0)) {
        effects[index]?.cleanup?.()
        effects[index] = { deps, cleanup: fn() }
      }
    },
    unmount() { for (const effect of effects) effect?.cleanup?.() },
  }
}

const context = { sessionId: 'session-b', label: 'Research', kind: 'bot', botId: 'b' }
const skill = { id: 'capability:research', sourceId: 'research', name: 'research', kind: 'skill', owner: 'capability', origin: 'user', description: 'Find evidence', status: 'configured', editable: true, removable: true }
const native = { id: 'native-mcp:lookup', sourceId: 'lookup', name: 'lookup', kind: 'mcp', owner: 'native-mcp', origin: 'user', status: 'unknown', editable: true, removable: true, revision: 'r1' }
const snapshot = (items = [skill, native], currentContext = null) => ({ items, contexts: [context, { sessionId: 'agent-a', label: 'Writing', kind: 'agent' }], currentContext, complete: true, warnings: [], nativeMcpAvailable: true })

test('the library has three tabs, searches source metadata, and never probes on listing', async () => {
  const ui = await load(() => snapshot([skill, native, { ...skill, id: 'capability:kit', kind: 'pack', name: 'kit', origin: 'learned' }]))
  ui.render(); ui.effects(); await tick()
  let tree = ui.render()
  assert.ok(byText(tree, 'Skills'))
  assert.ok(byText(tree, 'MCP servers'))
  assert.ok(byText(tree, 'Packs'))
  assert.equal(byLabel(tree, 'Current context').props.options[0].label, 'Library overview')
  assert.equal(nodes(tree, node => node.props['data-capability-id'] === skill.id).length, 1)
  assert.equal(nodes(tree, node => node.props['data-capability-id'] === native.id).length, 0)
  byText(tree, 'MCP servers').props.onClick()
  tree = ui.render()
  assert.equal(nodes(tree, node => node.props['data-capability-id'] === native.id).length, 1)
  byLabel(tree, 'Search skills and MCP servers').props.onChange({ target: { value: 'native' } })
  assert.equal(nodes(ui.render(), node => node.props['data-capability-id'] === native.id).length, 1)
  assert.deepEqual(ui.calls.map(call => call.endpoint), ['capability-center-list'])
})

test('turning workflows off removes its tab and returns an open workflow library to Skills', async () => {
  const ui = await load(() => snapshot())
  let roster = { capabilities: [], bots: [], prefs: {} }
  const draw = () => ui.render({ roster })
  try {
    draw(); ui.effects(); await tick()
    byText(draw(), 'Workflows').props.onClick()
    assert.equal(byText(draw(), 'Workflows').props['aria-pressed'], true)
    roster = { ...roster, prefs: { workflows: false } }
    draw(); ui.effects(); await tick()
    const hidden = draw()
    assert.equal(byText(hidden, 'Workflows'), undefined)
    assert.equal(byText(hidden, 'Skills').props['aria-pressed'], true)
    assert.equal(nodes(hidden, node => node.type?.name === 'WorkflowLibrary').length, 0)
    assert.equal(nodes(hidden, node => node.props['data-capability-id'] === skill.id).length, 1)
    roster = { ...roster, prefs: { workflows: true } }
    assert.equal(byText(draw(), 'Workflows').props['aria-pressed'], false)
    assert.deepEqual(ui.calls.map(call => call.endpoint), ['capability-center-list'])
  } finally { ui.unmount() }
})

test('context switches discard late snapshots and unmount discards pending requests', async () => {
  let oldResolve, agentResolve
  const ui = await load((_endpoint, payload) => payload.sessionId === 'agent-a'
    ? new Promise(resolve => { agentResolve = resolve })
    : new Promise(resolve => { oldResolve = resolve }))
  ui.render(); ui.effects(); await tick()
  byLabel(ui.render(), 'Current context').props.onChange('agent-a')
  ui.render(); ui.effects(); await tick()
  agentResolve(snapshot([{ ...skill, id: 'skill:new', name: 'new' }], { sessionId: 'agent-a', label: 'Writing', kind: 'agent' }))
  await tick()
  oldResolve(snapshot([{ ...skill, name: 'stale' }]))
  await tick()
  const tree = ui.render()
  assert.match(textOf(tree), /new/)
  assert.doesNotMatch(textOf(tree), /stale/)
  byLabel(tree, 'Current context').props.onChange('')
  ui.render(); ui.effects(); await tick(); ui.unmount()
  const writes = ui.writes
  oldResolve(snapshot())
  await tick()
  assert.equal(ui.writes, writes)
})

test('Workflows defaults to the open Agent session and respects an explicit shared overview', async () => {
  const ui = await load((_endpoint, payload) => snapshot(undefined, payload.sessionId ? { sessionId: payload.sessionId, kind: 'agent' } : null))
  const props = { currentSessionId: 'agent-a' }
  const draw = () => ui.render(props)
  const workflow = tree => nodes(tree, node => node.type?.name === 'WorkflowLibrary')[0]
  const scope = tree => byLabel(tree, 'Current context')
  try {
    draw(); ui.effects(); await tick()
    assert.equal(scope(draw()).props.value, '')
    byText(draw(), 'Workflows').props.onClick()
    assert.equal(workflow(draw()).props.sessionId, 'agent-a')
    assert.equal(scope(draw()).props.value, 'agent-a')

    scope(draw()).props.onChange('')
    assert.equal(workflow(draw()).props.sessionId, null)
    byText(draw(), 'Skills').props.onClick()
    byText(draw(), 'Workflows').props.onClick()
    assert.equal(workflow(draw()).props.sessionId, null)

    scope(draw()).props.onChange('session-b')
    assert.equal(workflow(draw()).props.sessionId, 'session-b')
  } finally { ui.unmount() }
})

test('the workflow library displays the logical Agent selection and acts on the current execution', async () => {
  const ui = await load(() => snapshot())
  const agent = { sessions: ['agent-a'], conversationVersions: { 'agent-a': { executionId: 'agent-edit', versions: [{ executionId: 'agent-a' }, { executionId: 'agent-edit' }] } } }
  const props = { roster: { capabilities: [], bots: [], agentOf: { 'agent-a': 'agent', 'agent-edit': 'agent' }, agentsById: { agent } },
    currentSessionId: 'agent-edit', presentation: 'desktop-center', surfaceMode: 'agent', selectedKind: 'workflow' }
  try {
    ui.render(props); ui.effects(); await tick()
    const library = nodes(ui.render(props), node => node.type?.name === 'WorkflowLibrary')[0]
    assert.equal(byLabel(library.props.contextControl, 'Current context').props.value, 'agent-a')
    assert.equal(library.props.sessionId, 'agent-edit')
  } finally { ui.unmount() }
})

test('a failed discovery can retry and an incomplete snapshot stays visible', async () => {
  let fail = true
  const ui = await load(() => { if (fail) throw new Error('Catalog unavailable'); return { ...snapshot(), complete: false, warnings: ['Workspace catalog unavailable'] } })
  ui.render(); ui.effects(); await tick()
  let tree = ui.render()
  assert.match(textOf(tree), /Catalog unavailable/)
  fail = false
  byText(tree, 'Retry').props.onClick()
  ui.render(); ui.effects(); await tick()
  tree = ui.render()
  assert.match(textOf(tree), /Some capabilities could not be discovered/)
  assert.match(textOf(tree), /Workspace catalog unavailable/)
})

test('opening current capabilities for another session closes the previous editor', async () => {
  const ui = await load(() => snapshot())
  ui.render({ sessionId: 'session-b' }); ui.effects(); await tick()
  byText(ui.render({ sessionId: 'session-b' }), 'Add skill').props.onClick()
  byText(ui.render({ sessionId: 'session-b' }), 'Instruction skill').props.onClick()
  assert.equal(nodes(ui.render({ sessionId: 'session-b' }), node => node.type?.name === 'CapabilityForm').length, 1)
  ui.render({ sessionId: 'agent-a' }); ui.effects()
  ui.render({ sessionId: 'agent-a' }); ui.effects(); await tick()
  assert.equal(nodes(ui.render({ sessionId: 'agent-a' }), node => node.type?.name === 'CapabilityForm').length, 0)
})

test('Add skill separates reusable instructions from the existing executable workflow editor', async () => {
  const ui = await load(() => snapshot())
  const props = { sessionId: 'session-b' }
  try {
    ui.render(props); ui.effects(); await tick()
    byText(ui.render(props), 'Add skill').props.onClick()
    let tree = ui.render(props)
    assert.equal(nodes(tree, node => node.type?.name === 'CapabilityForm').length, 0)
    assert.ok(byText(tree, 'Instruction skill'))
    assert.ok(byText(tree, 'Executable workflow'))
    byText(tree, 'Executable workflow').props.onClick()
    tree = ui.render(props)
    const library = nodes(tree, node => node.type?.name === 'WorkflowLibrary')[0]
    assert.ok(library)
    assert.equal(library.props.sessionId, 'session-b')
    assert.equal(library.props.initialCreate, true)
    assert.equal(byText(tree, 'Workflows').props['aria-pressed'], true)
    assert.equal(nodes(tree, node => node.type?.name === 'CapabilityForm').length, 0)
    byText(tree, 'Skills').props.onClick()
    byText(ui.render(props), 'Add skill').props.onClick()
    byText(ui.render(props), 'Instruction skill').props.onClick()
    tree = ui.render(props)
    const form = nodes(tree, node => node.type?.name === 'CapabilityForm')[0]
    assert.ok(form)
    assert.equal(form.props.draft.kind, 'skill')
    assert.equal(form.props.draft.content, '')
    assert.deepEqual(ui.calls.map(call => call.endpoint), ['capability-center-list'])
  } finally { ui.unmount() }
})

test('disabled workflows keep the instruction option and explain why execution is unavailable', async () => {
  const ui = await load(() => snapshot())
  const props = { roster: { capabilities: [], bots: [], prefs: { workflows: false } } }
  try {
    ui.render(props); ui.effects(); await tick()
    byText(ui.render(props), 'Add skill').props.onClick()
    const tree = ui.render(props)
    assert.equal(byText(tree, 'Instruction skill').props.disabled, false)
    assert.equal(byText(tree, 'Executable workflow').props.disabled, true)
    assert.match(textOf(tree), /Workflows are turned off/)
    byText(tree, 'Instruction skill').props.onClick()
    assert.equal(nodes(ui.render(props), node => node.type?.name === 'CapabilityForm').length, 1)
  } finally { ui.unmount() }
})

test('shared assignment targets the selected Bot and is absent for ordinary Agents', async () => {
  const saved = []
  const actions = { setBotCapability: async (...args) => saved.push(args) }
  const ui = await load((endpoint, payload) => endpoint === 'capability-center-read' ? { ...skill, content: 'Instructions' } : snapshot([skill], payload.sessionId === 'session-b' ? context : { sessionId: 'agent-a', kind: 'agent', label: 'Writing' }))
  const props = { sessionId: 'session-b', actions, roster: { capabilities: [{ name: 'research', kind: 'skill' }], byId: { b: { id: 'b', capabilities: [], packs: [] } } } }
  ui.render(props); ui.effects(); await tick()
  let tree = ui.render(props)
  nodes(tree, node => node.props['data-capability-id'] === skill.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  tree = ui.render(props)
  byText(tree, 'In catalog').props.onClick()
  await tick()
  assert.deepEqual(saved, [['b', 'research', true, 'catalog']])
  byLabel(tree, 'Current context').props.onChange('agent-a')
  ui.render(props); ui.effects(); await tick()
  tree = ui.render(props)
  nodes(tree, node => node.props['data-capability-id'] === skill.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  assert.equal(byText(ui.render(props), 'In catalog'), undefined)
})

test('pack inheritance is explained separately from the editable direct assignment', async () => {
  const inherited = { ...skill, mode: 'always', directMode: 'off', inheritedFrom: ['research-kit'] }
  const ui = await load(endpoint => endpoint === 'capability-center-read' ? inherited : snapshot([inherited], context))
  const props = { sessionId: 'session-b', roster: { capabilities: [], byId: { b: { id: 'b', capabilities: ['research-kit'] } } } }
  ui.render(props); ui.effects(); await tick()
  nodes(ui.render(props), node => node.props['data-capability-id'] === skill.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  const tree = ui.render(props)
  assert.equal(byText(tree, 'Off').props['aria-pressed'], true)
  assert.match(textOf(tree), /research-kit/)
  assert.match(textOf(tree), /Change the pack assignment/)
})

test('native diagnostics use explicit actions and revisions; read-only pages cannot mutate or probe', async () => {
  const ui = await load(endpoint => endpoint === 'capability-center-read' ? { ...native, revision: 'r2', config: { type: 'stdio', command: 'tool' }, tools: [{ name: 'find' }] } : snapshot([native]))
  ui.render(); ui.effects(); await tick()
  let tree = ui.render()
  byText(tree, 'MCP servers').props.onClick()
  tree = ui.render()
  nodes(tree, node => node.props['data-capability-id'] === native.id)[0].props.onClick()
  ui.render(); ui.effects(); await tick()
  tree = ui.render()
  assert.equal(ui.calls.some(call => /probe|restart/.test(call.endpoint)), false)
  await byText(tree, 'Probe connection').props.onClick()
  assert.deepEqual(plain(ui.calls.find(call => call.endpoint === 'capability-center-mcp-probe').payload), { id: native.id, expectedRevision: 'r2' })
  tree = ui.render({ roster: { readOnly: true } })
  for (const label of ['Probe connection', 'Restart server', 'Edit', 'Delete', 'Disable']) {
    const button = byText(tree, label)
    assert.ok(!button || button.props.disabled, label)
  }
})

test('SKILL.md import reads plain metadata without evaluating YAML and retains instructions for review', async () => {
  const { parseSkillFile } = await load(() => snapshot())
  assert.deepEqual(plain(parseSkillFile('---\nname: research\ndescription: >\n  Find sources\n  and evidence.\n---\n# Research\nCheck claims.\n')), { name: 'research', kind: 'skill', description: 'Find sources and evidence.', content: '# Research\nCheck claims.\n' })
  assert.throws(() => parseSkillFile('---\nname: !!js/function evil\n---\nBody'), /plain text/)
  assert.throws(() => parseSkillFile('---\nname: value\nBody'), /frontmatter/)
})

test('a failed native probe reports its outcome and cleanup warning without claiming success', async () => {
  const ui = await load(endpoint => endpoint === 'capability-center-read' ? native : endpoint === 'capability-center-mcp-probe'
    ? { ...native, probe: { ok: false, closeConfirmed: false, message: 'The server could not connect.', cleanupError: 'Cleanup failed.' } }
    : snapshot([native]))
  ui.render(); ui.effects(); await tick()
  byText(ui.render(), 'MCP servers').props.onClick()
  nodes(ui.render(), node => node.props['data-capability-id'] === native.id)[0].props.onClick()
  ui.render(); ui.effects(); await tick()
  await byText(ui.render(), 'Probe connection').props.onClick()
  const tree = ui.render()
  assert.match(textOf(tree), /The server could not connect/)
  assert.match(textOf(tree), /Cleanup failed/)
  assert.doesNotMatch(textOf(tree), /Connection checked/)
})

test('global MCP creation requires local command approval and preserves the catalog revision', async () => {
  const ui = await load(() => ({ ...snapshot(), nativeMcpRevision: 8 }))
  ui.render(); ui.effects(); await tick()
  byText(ui.render(), 'MCP servers').props.onClick()
  byText(ui.render(), 'Add global MCP server').props.onClick()
  let tree = ui.render()
  nodes(tree, node => node.type === 'input' && node.props.required)[0].props.onChange({ target: { value: 'lookup' } })
  nodes(ui.render(), node => node.type === 'textarea')[0].props.onChange({ target: { value: '{"transport":"stdio","command":"lookup","env":{"TOKEN":"[redacted]"}}' } })
  let form = nodes(ui.render(), node => node.type === 'form')[0]
  await form.props.onSubmit({ preventDefault() {} })
  assert.equal(ui.calls.some(call => call.endpoint === 'capability-center-mcp-save'), false)
  assert.match(textOf(ui.render()), /Allow this local command before saving/)
  nodes(ui.render(), node => node.type === 'input' && node.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } })
  form = nodes(ui.render(), node => node.type === 'form')[0]
  await form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(ui.calls.find(call => call.endpoint === 'capability-center-mcp-save').payload), { name: 'lookup', config: { transport: 'stdio', command: 'lookup', env: { TOKEN: '[redacted]' } }, expectedRevision: 8 })
})

test('import opens the shared skill editor for review without saving or changing its source', async () => {
  let saves = 0
  const ui = await load(() => snapshot())
  const props = { actions: { saveCapability: async () => { saves++ } } }
  ui.render(props); ui.effects(); await tick()
  const input = nodes(ui.render(props), node => node.type === 'input' && node.props.type === 'file')[0]
  const source = { size: 50, text: async () => '---\nname: research\n---\nCheck claims.' }
  await input.props.onChange({ target: { files: [source], value: 'SKILL.md' } })
  const tree = ui.render(props)
  const editor = nodes(tree, node => node.type?.name === 'CapabilityForm')[0]
  assert.equal(editor.props.draft.kind, 'skill')
  assert.equal(editor.props.draft.name, 'research')
  assert.equal(editor.props.draft.content, 'Check claims.')
  assert.match(textOf(tree), /Review the imported skill before saving/)
  assert.equal(saves, 0)
  assert.equal(await source.text(), '---\nname: research\n---\nCheck claims.')
})

test('plugin and workspace rows expose only their own source management', async () => {
  const opened = [], copied = []
  const plugin = { ...skill, id: 'plugin:research', owner: 'plugin', origin: 'plugin', editable: false, removable: false, manageSource: { page: 'plugins', id: 'provider' } }
  let item = plugin
  const ui = await load(endpoint => endpoint === 'capability-center-read' ? item : snapshot([item]), { navigator: { clipboard: { writeText: async path => copied.push(path) } } })
  const props = { actions: { openSettings: (...args) => opened.push(args) } }
  ui.render(props); ui.effects(); await tick()
  nodes(ui.render(props), node => node.props['data-capability-id'] === plugin.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  let tree = ui.render(props)
  assert.match(textOf(tree), /Plugin provided/)
  assert.equal(byText(tree, 'Edit'), undefined)
  assert.equal(byText(tree, 'Delete'), undefined)
  byText(tree, 'Manage source').props.onClick()
  assert.deepEqual(opened, [['plugins', 'provider']])
  item = { ...plugin, id: 'skill:workspace', owner: 'skill', origin: 'workspace', path: '/workspace/SKILL.md', manageSource: { page: 'workspace', path: '/workspace/SKILL.md' } }
  byText(tree, 'Refresh').props.onClick()
  ui.render(props); ui.effects(); await tick()
  nodes(ui.render(props), node => node.props['data-capability-id'] === item.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  tree = ui.render(props)
  await byText(tree, 'Copy source path').props.onClick()
  assert.deepEqual(copied, ['/workspace/SKILL.md'])
  assert.equal(opened.length, 1)
})

test('the center keeps manual editors and routes installed items to their source owners', async () => {
  const installed = { ...skill, owner: 'installed', id: 'installed:research', status: 'discovered', editable: false, source: 'https://github.com/example/research' }
  const plugin = { ...installed, kind: 'plugin', id: 'installed:plugin', name: 'Demo', status: 'restart-required', removable: false }
  const opened = []
  const props = { actions: { openSettings: (...args) => opened.push(args) } }
  const ui = await load((endpoint, payload) => endpoint === 'capability-center-read' ? [installed, plugin].find(item => item.id === payload.id) : snapshot([installed, plugin]))
  ui.render(props); ui.effects(); await tick()
  byText(ui.render(props), 'Install a capability').props.onClick()
  let tree = ui.render(props)
  assert.ok(nodes(tree, node => node.type?.name === 'CapabilityInstaller')[0])
  assert.ok(byText(tree, 'Add skill'))
  nodes(tree, node => node.props['data-capability-id'] === installed.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  tree = ui.render(props)
  assert.match(textOf(tree), /Discovered/)
  assert.match(textOf(tree), /github\.com\/example\/research/)
  byText(tree, 'Remove installation').props.onClick()
  await byText(ui.render(props), 'Confirm removal').props.onClick()
  assert.deepEqual(plain(ui.calls.find(call => call.endpoint === 'capability-install-remove').payload), { id: installed.id })
  byText(ui.render(props), 'Packs').props.onClick()
  nodes(ui.render(props), node => node.props['data-capability-id'] === plugin.id)[0].props.onClick()
  ui.render(props); ui.effects(); await tick()
  tree = ui.render(props)
  assert.match(textOf(tree), /Restart required/)
  assert.equal(byText(tree, 'Remove installation'), undefined)
  byText(tree, 'Manage source').props.onClick()
  assert.deepEqual(opened, [['plugins', undefined]])
})

test('installation revision changes refresh an open catalog and its selected detail', async () => {
  let managed = { ...native, id: 'installed:local', owner: 'installed', status: 'connected', tools: ['current-tool'] }
  const ui = await load(endpoint => endpoint === 'capability-center-read' ? managed : snapshot([managed], context))
  const props = value => ({ sessionId: 'session-b', roster: { capabilityInstallRevision: value } })
  ui.render(props(1)); ui.effects(); await tick()
  byText(ui.render(props(1)), 'MCP servers').props.onClick()
  nodes(ui.render(props(1)), node => node.props['data-capability-id'] === managed.id)[0].props.onClick()
  ui.render(props(1)); ui.effects(); await tick()
  assert.match(textOf(ui.render(props(1))), /Connected.*current-tool/)
  managed = { ...managed, status: 'installed', tools: [] }
  ui.render(props(2)); ui.effects(); await tick()
  const updated = textOf(ui.render(props(2)))
  assert.match(updated, /Installed/)
  assert.doesNotMatch(updated, /Connected|current-tool/)
  assert.deepEqual(ui.calls.map(call => call.endpoint), ['capability-center-list', 'capability-center-read', 'capability-center-list', 'capability-center-read'])
})

test('desktop group scope defaults to a room member and stays read-only while global management remains reachable', async () => {
  const room = { id: 'room-1', sessionId: 'room-current', name: 'Design', members: ['b', 'cold'] }
  const roster = { capabilities: [], rooms: [room], roomsById: { [room.sessionId]: room },
    byId: { b: { id: 'b', name: 'Writer' }, cold: { id: 'cold', name: 'Reviewer' } } }
  const view = { ...native, connectionStatus: 'connected', status: 'unknown' }
  const ui = await load((endpoint, payload) => {
    if (endpoint === 'capability-center-room-list') return { ...snapshot([view]), groupStatus: payload.memberId === 'cold' ? 'cold' : 'observed' }
    if (endpoint === 'capability-center-room-read') return view
    return snapshot([native])
  })
  const props = { roster, currentSessionId: room.sessionId, presentation: 'desktop-center', surfaceMode: 'bot', selectedKind: 'mcp' }
  const draw = (partial = {}) => ui.render({ ...props, ...partial })
  const addMenus = tree => {
    const header = nodes(tree, node => node.type?.name === 'CapabilityPageHeader')[0]
    return nodes(header?.props.tools, node => node.type?.name === 'CapabilityAddMenu')
  }
  draw(); ui.effects(); await tick()
  assert.deepEqual(plain(ui.calls[0]), { endpoint: 'capability-center-room-list', payload: { roomId: room.id, memberId: 'b' } })
  const scope = byLabel(draw(), 'Current context')
  const reviewer = scope.props.options.flatMap(option => option.options ?? [option]).find(option => option.label === 'Group · Design · Reviewer')
  assert.ok(reviewer)
  assert.match(textOf(draw()), /Availability for this group member/)
  scope.props.onChange(reviewer.value)
  draw(); ui.effects(); await tick()
  assert.match(textOf(draw()), /Availability has not been checked/)
  const item = nodes(draw(), node => node.props.item?.id === native.id)[0]
  assert.equal(item.props.status, 'Not checked')
  item.props.onClick()
  draw(); ui.effects(); await tick()
  const detail = draw()
  assert.match(textOf(detail), /Connection status: Connected/)
  for (const action of ['Probe connection', 'Restart server', 'Edit', 'Delete', 'Disable']) assert.equal(byText(detail, action), undefined)
  assert.equal(addMenus(detail).length, 0)
  byText(draw(), 'Back').props.onClick()
  byLabel(draw(), 'Current context').props.onChange('')
  draw(); ui.effects(); await tick()
  assert.equal(ui.calls.at(-1).endpoint, 'capability-center-list')
  assert.equal(addMenus(draw()).length, 1)
  const workflow = draw({ selectedKind: 'workflow' })
  const workflowScope = nodes(workflow, node => node.type?.name === 'WorkflowLibrary')[0].props.contextControl
  assert.match(textOf(workflowScope), /Showing shared workflows/)
  assert.equal(byLabel(workflowScope, 'Current context').props.options.some(option => option.options?.length), false)
})

test('desktop Bot scopes surface groups from a private chat while Agent and Settings scopes remain unchanged', async () => {
  const room = { id: 'room-1', name: 'Design', members: ['b'] }
  const roster = { capabilities: [], rooms: [room], byId: { b: { id: 'b', name: 'Writer' } } }
  const ui = await load(() => snapshot([skill], context))
  const props = { roster, currentSessionId: context.sessionId, presentation: 'desktop-center', surfaceMode: 'bot' }
  ui.render(props); ui.effects(); await tick()
  const roomLabel = tree => byLabel(tree, 'Current context').props.options.find(option => option.options)?.options.map(option => option.label)
  assert.deepEqual(plain(roomLabel(ui.render(props))), ['Group · Design · Writer'])
  assert.equal(roomLabel(ui.render({ ...props, surfaceMode: 'agent' })), undefined)
  assert.equal(roomLabel(ui.render({ roster })), undefined)
})
