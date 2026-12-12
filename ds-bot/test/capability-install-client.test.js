import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const nodes = (tree, match) => tree == null || typeof tree !== 'object' ? [] : [
  ...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match)),
]
const text = tree => tree == null || typeof tree === 'boolean' ? '' : typeof tree === 'object' ? tree.children.map(text).join('') : String(tree)
const button = (tree, label) => nodes(tree, node => node.type === 'button' && text(node) === label)[0]
const labeled = (tree, label) => nodes(tree, node => node.props['aria-label'] === label)[0]
const input = (tree, type) => nodes(tree, node => node.type === type)[0]
const edit = (field, value) => field.props.onChange({ target: { value } })
const submit = (tree, values = {}) => input(tree, 'form').props.onSubmit({ preventDefault() {}, currentTarget: { values } })
const bundle = () => build({ entryPoints: [fileURLToPath(new URL('../src/client/capability-install.js', import.meta.url))], bundle: true, format: 'cjs', write: false, platform: 'node', logLevel: 'silent', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })

async function load(rpc, name = 'CapabilityInstaller') {
  const { outputFiles } = await bundle()
  const calls = [], timers = new Map(), effects = [], components = new Map()
  let hooks, hookAt, writes = 0, nextTimer = 0
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const target = hooks, index = hookAt++
      if (!(index in target)) target[index] = typeof initial === 'function' ? initial() : initial
      return [target[index], value => { writes++; target[index] = typeof value === 'function' ? value(target[index]) : value }]
    },
    useRef(value) { return hooks[hookAt++] ??= { current: value } },
    useCallback(fn) { return hooks[hookAt++] ??= fn },
    useEffect(fn, deps) {
      const target = hooks, index = hookAt++, current = target[index]
      if (!current || !deps || current.deps.length !== deps.length || deps.some((value, i) => !Object.is(value, current.deps[i]))) effects.push(() => {
        current?.cleanup?.()
        target[index] = { deps, cleanup: fn() }
      })
    },
    useId: () => 'install-test',
  }
  react.useLayoutEffect = react.useEffect
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, URL, URLSearchParams, AbortController, console,
    FormData: class { constructor({ values }) { this.values = values } get(key) { return this.values[key] ?? null } },
    setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer },
    clearTimeout(id) { timers.delete(id) },
    require: key => ({ react, 'react-dom': {}, '@deepseek-ai/dsh-client-ui-primitives': {} })[key],
    fetch: async (_url, init) => {
      const { endpoint, payload } = JSON.parse(init.body)
      const action = endpoint.replace(/^capability-install-/, '')
      calls.push({ action, payload, signal: init.signal })
      try { return { ok: true, json: async () => ({ ok: true, value: await rpc(action, payload) }) } }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: error.message } }) } }
    },
  })
  const seen = new Set()
  function expand(tree, path) {
    if (tree == null || typeof tree !== 'object') return tree
    if (tree.type?.name === 'SelectMenu') return tree
    if (typeof tree.type === 'function') {
      const key = `${path}/${tree.type.name}/${tree.props.key ?? ''}`
      seen.add(key)
      if (!components.has(key)) components.set(key, [])
      hooks = components.get(key)
      hookAt = 0
      return expand(tree.type(tree.props), `${key}/result`)
    }
    return { ...tree, children: tree.children.map((child, i) => expand(child, `${path}/${child?.props?.key ?? i}`)) }
  }
  return {
    calls, get writes() { return writes }, get timers() { return timers.size },
    render(props = {}) {
      seen.clear()
      const tree = expand(react.createElement(module.exports[name], { sessionId: 'one', ...props }), 'root')
      for (const [key, list] of components) if (!seen.has(key)) {
        for (const item of list) item?.cleanup?.()
        components.delete(key)
      }
      for (const effect of effects.splice(0)) effect()
      return tree
    },
    advance() { for (const [id, fn] of Array.from(timers)) { timers.delete(id); fn() } },
    unmount() { for (const list of components.values()) for (const item of list) item?.cleanup?.(); components.clear() },
  }
}

const source = 'https://github.com/example/tools'
const installView = change => ({ id: 'plan-1', sessionId: 'one', kind: 'skill', name: 'Research', source, scope: 'current', scopeLabel: 'Research Bot', status: 'review', ...change })
const list = (operations = [], installed = []) => ({ operations, installed })
const click = (tree, label) => button(tree, label).props.onClick()

// A resolve can inspect the source, but installation needs a separate click.
test('one source field binds kind, target, and a deliberate candidate choice to review', async () => {
  const ui = await load((action, payload) => action === 'list' ? list()
    : payload.skillPath ? installView({ revision: 'abc123', id: 'plan-2', scope: 'shared', scopeLabel: 'Shared' })
      : installView({ scope: 'shared', scopeLabel: 'Shared', status: 'choose-skill', candidates: [{ path: 'a', name: 'Research' }, { path: 'b', name: 'Review' }] }))
  let tree = ui.render()
  assert.equal(nodes(tree, node => node.type === 'textarea').length, 1)
  edit(input(tree, 'textarea'), source)
  labeled(ui.render(), 'Capability type').props.onChange('skill')
  labeled(ui.render(), 'Install for').props.onChange('shared')
  await submit(ui.render())
  tree = ui.render()
  assert.deepEqual(ui.calls.find(call => call.action === 'resolve').payload, { sessionId: 'one', input: source, kind: 'skill', scope: 'shared' })
  assert.equal(ui.calls.some(call => call.action === 'apply'), false)
  edit(labeled(tree, 'Select a skill'), 'b')
  await click(ui.render(), 'Review selection')
  tree = ui.render()
  assert.deepEqual(ui.calls.filter(call => call.action === 'resolve').at(-1).payload, { sessionId: 'one', planId: 'plan-1', skillPath: 'b', scope: 'shared' })
  assert.match(text(tree), /abc123/)
  assert.equal(button(tree, 'Install capability').props.disabled, false)
  assert.equal(ui.calls.some(call => call.action === 'apply'), false)
  labeled(tree, 'Install for').props.onChange('current')
  assert.equal(button(ui.render(), 'Install capability'), undefined)
})

test('credentials appear only in password fields and script consent sends the exact receipt', async () => {
  const ui = await load((action, payload) => {
    if (action === 'list') return list()
    if (action === 'resolve') return installView({ kind: 'mcp', status: 'waiting-credentials', requirements: [{ name: 'LOOKUP_TOKEN' }] })
    if (action === 'apply' && !payload.buildApproval) return installView({ id: 'op-1', kind: 'mcp', status: 'waiting-approval', buildApproval: 'exact-receipt', pendingBuilds: ['runner@1.0.0'] })
    return installView({ id: 'op-1', status: 'installing' })
  })
  const mcp = '{"headers":{"Authorization":"${LOOKUP_TOKEN}"}}'
  edit(input(ui.render(), 'textarea'), mcp)
  await submit(ui.render())
  let tree = ui.render()
  const secret = nodes(tree, node => node.type === 'input' && node.props.type === 'password')[0]
  assert.ok(secret)
  assert.equal(secret.props.autoComplete, 'off')
  assert.equal(secret.props.value, undefined)
  const cardForm = nodes(tree, node => node.type === 'form').at(-1)
  await cardForm.props.onSubmit({ preventDefault() {}, currentTarget: { values: { [secret.props.name]: 'test-only-secret' }, reset() {} } })
  const first = ui.calls.find(call => call.action === 'apply')
  assert.deepEqual(first.payload, { sessionId: 'one', planId: 'plan-1', credentials: { LOOKUP_TOKEN: 'test-only-secret' } })
  tree = ui.render()
  assert.match(text(tree), /runner@1\.0\.0/)
  assert.doesNotMatch(text(tree), /test-only-secret|exact-receipt/)
  await click(tree, 'Allow scripts and install')
  assert.deepEqual(ui.calls.filter(call => call.action === 'apply').at(-1).payload, { sessionId: 'one', planId: 'op-1', buildApproval: 'exact-receipt' })
})

test('dock hides when empty and fetches only the viewed session; it passively polls active operations', async () => {
  const ui = await load((action, payload) => action === 'list' ? list(payload.sessionId === 'one' ? [] : [
    installView({ id: 'op-2', sessionId: 'two', status: 'installing', stage: 'connecting', kind: 'mcp' }),
    installView({ id: 'foreign', name: 'Foreign', sessionId: 'other' }),
  ]) : installView({ id: 'op-2', sessionId: 'two', status: 'connected', tools: ['lookup'] }), 'CapabilityInstallDock')
  ui.render(); await tick()
  assert.equal(ui.render(), null)
  assert.equal(ui.timers, 0)
  ui.render({ sessionId: 'two' }); await tick()
  const tree = ui.render({ sessionId: 'two' })
  assert.doesNotMatch(text(tree), /Foreign/)
  assert.match(text(tree), /Connecting/)
  assert.equal(ui.timers, 1)
  ui.advance(); await tick()
  assert.match(text(ui.render({ sessionId: 'two' })), /Connected.*lookup/)
  ui.advance()
  assert.equal(ui.render({ sessionId: 'two' }), null)
  assert.equal(ui.timers, 0)
  assert.deepEqual(ui.calls.map(({ action, payload }) => [action, payload]), [['list', { sessionId: 'one' }], ['list', { sessionId: 'two' }], ['status', { sessionId: 'two', id: 'op-2' }]])
})

test('failed operations can retry, cancelled work stays cancelled, and removal uses the installed ID', async () => {
  const ui = await load((action, payload) => {
    if (action === 'list') return list([], [installView({ id: 'saved', status: 'installed', removable: true })])
    if (action === 'resolve') return installView()
    if (action === 'apply') return installView({ id: 'op-3', status: 'installing' })
    if (action === 'status') return installView({ id: 'op-3', status: 'failed', message: 'Could not connect.' })
    if (action === 'cancel') return installView({ id: 'op-3', status: 'cancelled' })
    assert.equal(payload.id, 'saved')
    return { removed: true }
  })
  edit(input(ui.render(), 'textarea'), source)
  await submit(ui.render())
  await click(ui.render(), 'Install capability')
  ui.render(); ui.advance(); await tick()
  assert.match(text(ui.render()), /Could not connect/)
  await click(ui.render(), 'Retry')
  assert.match(text(ui.render()), /Review installation/)
  await click(ui.render(), 'Install capability')
  await click(ui.render(), 'Cancel installation')
  assert.match(text(ui.render()), /Cancelled/)
  click(ui.render(), 'Remove installation')
  await click(ui.render(), 'Confirm removal')
  assert.deepEqual(ui.calls.find(call => call.action === 'remove').payload, { sessionId: 'one', id: 'saved' })
})

test('session switches and unmount abort requests, and late responses cannot revive old state', async () => {
  const first = deferred(), second = deferred()
  const ui = await load((action, payload) => action === 'list' ? list() : payload.sessionId === 'one' ? first.promise : second.promise)
  edit(input(ui.render(), 'textarea'), source)
  const oldWork = submit(ui.render())
  const next = { sessionId: 'two' }
  assert.doesNotMatch(text(ui.render(next)), /Review installation/)
  assert.equal(ui.calls.find(call => call.action === 'resolve').signal.aborted, true)
  edit(input(ui.render(next), 'textarea'), source)
  const newWork = submit(ui.render(next))
  first.resolve(installView({ name: 'Stale result' })); await oldWork
  assert.doesNotMatch(text(ui.render(next)), /Stale result/)
  ui.unmount()
  const writes = ui.writes
  second.resolve(installView({ sessionId: 'two' })); await newWork
  assert.equal(ui.writes, writes)
})

test('a shared install can be resumed from the library overview without a current scope', async () => {
  const ui = await load((action) => action === 'list' ? list([installView({ sessionId: undefined, scope: 'shared', status: 'installing', stage: 'files' })]) : installView({ sessionId: undefined, scope: 'shared', status: 'discovered' }))
  const props = { sessionId: undefined, showInstalled: false }
  assert.deepEqual(labeled(ui.render(props), 'Install for').props.options.map(option => option.value).join(','), 'shared')
  await tick()
  assert.match(text(ui.render(props)), /Copying skill files/)
  ui.advance(); await tick()
  assert.match(text(ui.render(props)), /Discovered/)
  assert.deepEqual(ui.calls.map(({ action, payload }) => [action, payload]), [['list', {}], ['status', { id: 'plan-1' }]])
})

test('a late status reply cannot overwrite cancellation', async () => {
  const staleStatus = deferred()
  const ui = await load(action => action === 'list' ? list([installView({ status: 'installing' })])
    : action === 'status' ? staleStatus.promise : installView({ status: 'cancelled' }), 'CapabilityInstallDock')
  ui.render(); await tick(); ui.render(); ui.advance(); await tick()
  await click(ui.render(), 'Cancel installation')
  assert.match(text(ui.render()), /Cancelled/)
  staleStatus.resolve(installView({ status: 'installing', message: 'Stale poll result' })); await tick()
  assert.doesNotMatch(text(ui.render()), /Stale poll result/)
  ui.advance()
  assert.equal(ui.render(), null)
  assert.equal(ui.timers, 0)
})

test('a dock already open discovers a newly published operation without polling idle chats', async () => {
  let operations = []
  const ui = await load(() => list(operations), 'CapabilityInstallDock')
  ui.render({ refreshKey: 1 }); await tick()
  assert.equal(ui.render({ refreshKey: 1 }), null)
  assert.equal(ui.timers, 0)
  operations = [installView()]
  ui.render({ refreshKey: 2 }); await tick()
  assert.match(text(ui.render({ refreshKey: 2 })), /Review installation/)
  assert.deepEqual(ui.calls.map(call => call.action), ['list', 'list'])
})

test('a completed dock operation uses the current installation status and tool list', async () => {
  const connected = installView({ kind: 'mcp', status: 'connected', installedId: 'saved', tools: ['obsolete-tool'], message: 'Obsolete connection' })
  let rows = [{ id: 'saved', status: 'connected', tools: ['current-tool'] }]
  const ui = await load(() => list([connected], rows), 'CapabilityInstallDock')
  const rendered = async refreshKey => {
    ui.render({ refreshKey }); await tick()
    return text(ui.render({ refreshKey }))
  }
  const ready = await rendered(1)
  assert.match(ready, /Connected.*current-tool/)
  assert.doesNotMatch(ready, /[Oo]bsolete/)
  rows = [{ id: 'saved', status: 'installed', message: 'Session availability is not confirmed.' }]
  const unverified = await rendered(2)
  assert.match(unverified, /Installed.*Session availability is not confirmed/)
  assert.doesNotMatch(unverified, /Connected|Available tools|obsolete-tool|current-tool/)
  rows = []
  const unavailable = await rendered(3)
  assert.match(unavailable, /Unavailable/)
  assert.doesNotMatch(unavailable, /Connected|Available tools|obsolete-tool|current-tool/)
  ui.advance()
  assert.equal(ui.render({ refreshKey: 3 }), null)
  assert.equal(await rendered(4), '')
  assert.equal(ui.timers, 0)
})

test('chat skips old completions, keeps pending approvals and dismisses each result independently', async () => {
  const operations = [
    installView({ id: 'old', name: 'Old result', status: 'connected', finishedAt: Date.now() - 60_000 }),
    installView({ id: 'current', name: 'comfyui-node', status: 'installed', finishedAt: Date.now() }),
    installView({ id: 'failed', name: 'Failed service', status: 'failed', message: 'Could not connect.' }),
    installView({ id: 'pending', name: 'Pending service', status: 'waiting-credentials', requirements: [{ name: 'ACCOUNT' }] }),
  ]
  const ui = await load(() => list(operations), 'CapabilityInstallDock')
  ui.render(); await tick()
  const tree = ui.render()
  assert.doesNotMatch(text(tree), /Old result/)
  assert.match(text(tree), /comfyui-node.*Installed/)
  assert.equal(ui.timers, 1)
  ui.advance()
  const after = ui.render()
  assert.doesNotMatch(text(after), /comfyui-node/)
  assert.match(text(after), /Failed service.*Could not connect/)
  await click(after, 'Dismiss')
  ui.render({ sessionId: 'two' }); await tick()
  ui.render({ sessionId: 'one' }); await tick()
  const remounted = ui.render()
  assert.doesNotMatch(text(remounted), /Old result|comfyui-node|Failed service|Dismiss/)
  assert.match(text(remounted), /Pending service.*Credentials required/)
  assert.ok(button(remounted, 'Cancel installation'))
  assert.ok(ui.calls.every(call => call.action === 'list'))
  assert.equal(ui.timers, 0)
})

test('review shows the exact argument boundaries and safe connection fields as text', async () => {
  const command = (id, name, args) => installView({ id, name, kind: 'mcp', source: 'npm:lookup@1.2.3', review: [
    { label: 'Command', value: 'npx' }, { label: 'Arguments', value: args },
    { label: 'Environment: MODE', value: '<example>' },
  ] })
  const first = command('op-1', 'Lookup one', '"lookup@1.2.3" "--mode fast"')
  const second = command('op-2', 'Lookup two', '"lookup@1.2.3" "--mode" "fast"')
  const remote = installView({ id: 'op-3', kind: 'mcp', source: 'https://example.test/mcp', review: [
    { label: 'URL', value: 'https://example.test/mcp?format=text' },
    { label: 'Header: Authorization', value: 'Bearer ${LOOKUP_TOKEN}' },
  ] })
  const ui = await load(() => list([first, second, remote]), 'CapabilityInstallDock')
  ui.render(); await tick()
  const tree = ui.render()
  const rows = nodes(tree, node => node.type === 'dl' && node.props['aria-label'] === 'Connection details')
  assert.deepEqual(rows.map(row => nodes(row, node => node.type === 'code').map(text)), [
    ['npx', '"lookup@1.2.3" "--mode fast"', '<example>'],
    ['npx', '"lookup@1.2.3" "--mode" "fast"', '<example>'],
    ['https://example.test/mcp?format=text', 'Bearer ${LOOKUP_TOKEN}'],
  ])
  assert.equal(nodes(tree, node => node.props.dangerouslySetInnerHTML).length, 0)
})

test('an open Settings review follows the same operation changed elsewhere', async () => {
  const original = installView({ kind: 'mcp' })
  let operation = original
  let installed = []
  const ui = await load(action => action === 'list' ? list([
    installView({ id: 'other', name: 'Other install' }), operation,
  ], installed) : original)
  const props = refreshKey => ({ refreshKey, showInstalled: false })
  edit(input(ui.render(props(1)), 'textarea'), source)
  await submit(ui.render(props(1)))
  assert.match(text(ui.render(props(1))), /Review installation/)
  operation = { ...original, status: 'installing', stage: 'connecting' }
  ui.render(props(2)); await tick()
  assert.match(text(ui.render(props(2))), /Connecting/)
  assert.equal(button(ui.render(props(2)), 'Install capability'), undefined)
  operation = { ...original, status: 'connected', installedId: 'saved' }
  installed = [{ id: 'saved', status: 'connected', tools: ['lookup'] }]
  ui.render(props(3)); await tick()
  const updated = text(ui.render(props(3)))
  assert.match(updated, /Connected.*lookup/)
  assert.doesNotMatch(updated, /Other install/)
  assert.equal(ui.timers, 0)
})

test('a late Settings list cannot overwrite local cancellation', async () => {
  const stale = deferred()
  const original = installView()
  let calls = 0
  const ui = await load(action => {
    if (action === 'list') return ++calls === 2 ? stale.promise : list([original])
    if (action === 'resolve') return original
    assert.equal(action, 'cancel')
    return { ...original, status: 'cancelled' }
  })
  ui.render({ refreshKey: 1 }); await tick()
  ui.render({ refreshKey: 2 })
  await click(ui.render({ refreshKey: 2 }), 'Cancel installation')
  stale.resolve(list([original])); await tick()
  assert.match(text(ui.render({ refreshKey: 2 })), /Cancelled/)
  assert.equal(button(ui.render({ refreshKey: 2 }), 'Install capability'), undefined)
})


test('a Settings review resumed from the list reflects external cancellation', async () => {
  let view = installView()
  const ui = await load(() => list([view]))
  ui.render({ refreshKey: 1 }); await tick()
  assert.match(text(ui.render({ refreshKey: 1 })), /Review installation/)
  view = { ...view, status: 'cancelled' }
  ui.render({ refreshKey: 2 }); await tick()
  const updated = ui.render({ refreshKey: 2 })
  assert.match(text(updated), /Cancelled/)
  assert.equal(button(updated, 'Install capability'), undefined)
})
