import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const stubs = {
  'cells.js': 'export const workPhrase = () => ""\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    export const IconUserOutlineMedium = ({ size }) => ({ type: 'icon-user', props: { size, children: [] } })
    export const IconAgentPresetOutlineMedium = ({ size }) => ({ type: 'icon-preset', props: { size, children: [] } })
    export const IconArchiveOutlineMedium = ({ size }) => ({ type: 'icon-archive', props: { size, children: [] } })
    export const IconSettingsOutlineMedium = ({ size }) => ({ type: 'icon-settings', props: { size, children: [] } })
    export const MarkdownText = ({ text }) => ({ type: 'markdown', props: { text, children: [text] } })
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
}

const entryCode = `
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export {
    createSlotRegistry,
    SlotErrorBoundary,
    SETTINGS_SECTION_SLOT,
    SETTINGS_GENERAL_ITEM_SLOT,
    SHELL_OVERLAY_SLOT,
    TOOL_VIEW_SLOT,
  } from './ui/src/slots.js'
  export { extractSchemaFields } from './ui/src/engine-settings.js'
  export { registerEngineSettingsPlugin, useDshSettingsBridge } from './ui/src/engine-settings-bridge.js'
  export { ClassicSidebar, ClassicHeader, AgentEmptyHero } from './ui/src/classic-sidebar.js'
  export { foregroundApprovalsOf } from './ui/src/approval-dock.js'
  export { createTeam } from './ui/src/team.js'
  export { keepDraft, takeDraft } from '../ds-bot/src/client/draft-keep.js'
  export { createLocale, LANGUAGE_STORAGE_KEY } from './ui/src/locale.js'
  export { matchProviderId, ProviderLogo } from '../ds-bot/src/client/provider-logos.js'
  export { AppearancePage } from '../ds-bot/src/client/appearance-page.js'
  export { Switch } from '../ds-bot/src/client/bot-settings.js'
  export { allThemes } from '../ds-bot/src/client/themes.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'chunk4-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /(src\/client\/(cells|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'c4-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'c4-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'c4-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  lazy: (loader) => {
    const LazyStub = props => ({ type: 'lazy-stub', props: { loader, ...props, children: [] } })
    LazyStub._loader = loader
    return LazyStub
  },
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  createContext: value => ({ value }),
  useContext: context => context.value,
  useState(initial) {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useMemo(make, deps) {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useId: () => slot(() => ({ id: 'test-id' })).id,
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore(subscribe, getSnapshot) {
    const value = getSnapshot()
    effect(() => subscribe(() => {}), [subscribe])
    return value
  },
}

const memoryStorage = () => {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: k => { map.delete(k) },
    clear: () => { map.clear() },
  }
}

function loadMod(callHandler = async () => ({}), globals = {}) {
  const storage = memoryStorage()
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    URL,
    localStorage: storage,
    sessionStorage: memoryStorage(),
    window: {
      location: { origin: 'http://127.0.0.1:41901' },
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: storage,
    },
    document: {
      body: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
      documentElement: { dataset: {} },
    },
    __testCall: callHandler,
    require(name) {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      throw new Error(`Unexpected require: ${name}`)
    },
    module: { exports: {} },
    exports: {},
  }
  Object.assign(sandbox, globals)
  sandbox.exports = sandbox.module.exports
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: sandbox.module.exports, storage }
}

function renderTree(Component, props = {}) {
  const fibers = new Map()
  const expand = (node, path = '0') => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const instance = new node.type(node.props)
        try {
          return expand(instance.render(), `${path}:cls`)
        } catch (error) {
          if (typeof node.type.getDerivedStateFromError === 'function') {
            instance.state = { ...instance.state, ...node.type.getDerivedStateFromError(error) }
            instance.componentDidCatch?.(error)
            return expand(instance.render(), `${path}:cls-err`)
          }
          throw error
        }
      }
      const fiber = fibers.get(path) ?? { index: 0, slots: [] }
      fibers.set(path, fiber)
      fiber.index = 0
      const prev = current
      current = { fiber, effects: [] }
      let rendered
      try { rendered = node.type(node.props) } finally { current = prev }
      return expand(rendered, `${path}:fn`)
    }
    const children = (node.props?.children ?? []).map((child, i) => expand(child, `${path}.${i}`))
    return { ...node, props: { ...node.props, children } }
  }
  return expand({ type: Component, props })
}

function findAll(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, predicate, out)
    return out
  }
  if (predicate(tree)) out.push(tree)
  for (const child of tree.props?.children ?? []) findAll(child, predicate, out)
  return out
}

test('Cordis-style plugin runtime handles provide/inject lifecycle, themes, slots, fault isolation, and retry', async () => {
  const { mod } = loadMod()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  const events = []
  const Widget = () => ({ type: 'div', props: { children: ['ok'] } })

  // Plugin depending on a service waits until the service is provided.
  const disposeDependent = runtime.use({ id: 'ext.viewer', inject: ['data'] }, (ctx) => {
    events.push(`start:${ctx.get('data')}`)
    ctx.slot({ name: mod.TOOL_VIEW_SLOT, key: 'custom_tool' }, Widget)
    ctx.theme('ocean', {
      label: 'Ocean',
      light: { bg: '#f0f8ff', sidebar: '#e0f0ff', bubble: '#d0e8ff', card: '#ffffff', text: '#102030', user: '#102030', userText: '#ffffff', accent: '#0066cc' },
      dark: { bg: '#0b1622', sidebar: '#102030', bubble: '#1a2c40', card: '#142436', text: '#eef6ff', user: '#eef6ff', userText: '#0b1622', accent: '#4da3ff' },
    })
    ctx.effect(() => () => events.push('cleanup'))
  })

  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.viewer').status, 'waiting')
  assert.equal(slots.resolve(mod.TOOL_VIEW_SLOT, 'custom_tool'), undefined)
  assert.equal(mod.allThemes().ocean, undefined)

  // Providing the service activates the waiting plugin, registering slot & theme.
  const dropData = runtime.provide('data', 'v1')
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.viewer').status, 'active')
  assert.equal(slots.resolve(mod.TOOL_VIEW_SLOT, 'custom_tool'), Widget)
  assert.equal(mod.allThemes().ocean?.label, 'Ocean')
  assert.deepEqual(events, ['start:v1'])

  // Removing the service automatically disposes slot, theme, and effect cleanup!
  dropData()
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.viewer').status, 'waiting')
  assert.equal(slots.resolve(mod.TOOL_VIEW_SLOT, 'custom_tool'), undefined)
  assert.equal(mod.allThemes().ocean, undefined)
  assert.deepEqual(events, ['start:v1', 'cleanup'])
  disposeDependent()

  // Fault isolation: throwing plugin fails alone, rolls back partial registrations, and supports retry.
  let shouldThrow = true
  const FlakyView = () => ({ type: 'span', props: { children: ['recovered'] } })
  runtime.use({ id: 'ext.flaky' }, (ctx) => {
    ctx.slot({ name: mod.SHELL_OVERLAY_SLOT, id: 'flaky' }, FlakyView)
    if (shouldThrow) throw new Error('boom during init')
  })
  const HealthyView = () => ({ type: 'span', props: { children: ['healthy'] } })
  runtime.use({ id: 'ext.healthy' }, (ctx) => {
    ctx.slot({ name: mod.SHELL_OVERLAY_SLOT, id: 'healthy' }, HealthyView)
  })

  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.flaky').status, 'error')
  assert.match(runtime.getSnapshot().find(p => p.id === 'ext.flaky').error, /boom during init/)
  assert.equal(slots.list(mod.SHELL_OVERLAY_SLOT).some(e => e.id === 'flaky'), false, 'partial slot registration rolled back on throw')
  assert.equal(slots.list(mod.SHELL_OVERLAY_SLOT).some(e => e.id === 'healthy'), true, 'healthy sibling unaffected')

  shouldThrow = false
  assert.equal(runtime.retry('ext.flaky'), true)
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.flaky').status, 'active')
  assert.equal(slots.list(mod.SHELL_OVERLAY_SLOT).some(e => e.id === 'flaky'), true)

  // Async rejection is also isolated and rolled back cleanly.
  runtime.use({ id: 'ext.async-bad' }, async (ctx) => {
    ctx.slot({ name: mod.SHELL_OVERLAY_SLOT, id: 'async-bad' }, FlakyView)
    await Promise.resolve()
    throw new Error('async boom')
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.async-bad').status, 'error')
  assert.equal(slots.list(mod.SHELL_OVERLAY_SLOT).some(e => e.id === 'async-bad'), false)
})

test('extractSchemaFields decodes Schemastery toJSON graphs including enums, nested objects, and redacted secrets', () => {
  const { mod } = loadMod()
  const schema = {
    uid: 17,
    refs: {
      2: { type: 'number', meta: { default: 30, min: 1, max: 200, description: 'Max turns' } },
      5: { type: 'boolean', meta: { default: true } },
      6: { type: 'const', meta: {}, value: 'auto' },
      7: { type: 'const', meta: {}, value: 'strict' },
      9: { type: 'union', meta: { default: 'auto' }, list: [6, 7] },
      11: { type: 'string', meta: { role: 'secret' } },
      12: { type: 'string', meta: { hidden: true } },
      15: { type: 'number', meta: { min: 1, max: 600, default: 30 } },
      16: { type: 'object', meta: {}, dict: { timeout: 15 } },
      17: {
        type: 'object',
        meta: {},
        dict: { maxTurns: 2, enabled: 5, mode: 9, apiKey: 11, internalFlag: 12, nested: 16 },
      },
    },
  }
  const fields = mod.extractSchemaFields(
    schema,
    { maxTurns: 40, enabled: false, mode: 'strict', nested: { timeout: 45 } },
    [{ path: ['apiKey'], set: true }],
  )
  assert.deepEqual(Array.from(fields, f => [Array.from(f.path).join('.'), f.kind]), [
    ['maxTurns', 'number'],
    ['enabled', 'boolean'],
    ['mode', 'select'],
    ['apiKey', 'secret'],
    ['nested.timeout', 'number'],
  ])
  assert.equal(fields.find(f => f.path[0] === 'maxTurns').value, 40)
  assert.equal(fields.find(f => f.path[0] === 'enabled').value, false)
  assert.equal(fields.find(f => f.path[0] === 'mode').options.length, 2)
  assert.equal(fields.find(f => f.path[0] === 'apiKey').isSet, true)
  assert.equal(fields.find(f => f.path.join('.') === 'nested.timeout').value, 45)
})

test('Engine settings plugin registers all sections + session-log item, and AppearancePage disables Window material when a background is set', () => {
  const { mod } = loadMod()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  mod.registerEngineSettingsPlugin(runtime)

  const sectionIds = Array.from(slots.list(mod.SETTINGS_SECTION_SLOT), entry => entry.id)
  assert.deepEqual(sectionIds, ['account', 'plugins', 'agent-presets', 'archived-sessions'])
  assert.deepEqual(Array.from(slots.list(mod.SETTINGS_GENERAL_ITEM_SLOT), entry => entry.id), ['language', 'session-log-deepseek'])

  // Bot mode hides Archived sessions from the Settings bridge; Classic Agent mode exposes it.
  const Probe = ({ surfaceMode }) => {
    const bridge = mod.useDshSettingsBridge(slots, { surfaceMode })
    return { type: 'probe', props: { ids: bridge.sections.map(s => s.id), items: bridge.items.map(i => i.id), children: [] } }
  }
  const botBridge = renderTree(Probe, { surfaceMode: 'bot' })
  assert.deepEqual(Array.from(botBridge.props.ids), ['account', 'plugins', 'agent-presets'])
  assert.deepEqual(Array.from(botBridge.props.items), ['language', 'session-log-deepseek'])
  const agentBridge = renderTree(Probe, { surfaceMode: 'agent' })
  assert.deepEqual(Array.from(agentBridge.props.ids), ['account', 'plugins', 'agent-presets', 'archived-sessions'])

  const Section = ({ children }) => ({ type: 'section', props: { children } })
  const Row = ({ label, children }) => ({ type: 'row', props: { label, children } })
  const Choice = () => ({ type: 'choice', props: { children: [] } })

  // Without custom background: Window material switch is enabled and on by default.
  const saved = []
  const actions = { setPrefs: patch => { saved.push(patch); return Promise.resolve() } }
  const treeDefault = renderTree(mod.AppearancePage, {
    roster: { prefs: {} },
    actions,
    run: p => p,
    Section,
    Row,
    Choice,
    Switch: mod.Switch,
    ownWindow: true,
  })
  const materialSwitches = findAll(treeDefault, node => node.type === 'button' && node.props?.role === 'switch' && node.props?.['aria-label'] === 'Window material')
  assert.equal(materialSwitches.length, 1)
  assert.equal(materialSwitches[0].props['aria-checked'], true)
  assert.equal(materialSwitches[0].props.disabled, false)
  materialSwitches[0].props.onClick()
  assert.deepEqual(structuredClone(saved[0]), { appearance: { material: false } })

  // With custom background: Window material switch turns off and disables cleanly.
  const treeWithBg = renderTree(mod.AppearancePage, {
    roster: { prefs: { appearance: { background: { kind: 'color', color: '#dfe6f5' }, material: true } } },
    actions,
    run: p => p,
    Section,
    Row,
    Choice,
    Switch: mod.Switch,
    ownWindow: true,
  })
  const disabledSwitches = findAll(treeWithBg, node => node.type === 'button' && node.props?.role === 'switch' && node.props?.['aria-label'] === 'Window material')
  assert.equal(disabledSwitches.length, 1)
  assert.equal(disabledSwitches[0].props['aria-checked'], false)
  assert.equal(disabledSwitches[0].props.disabled, true)
})

test('Classic Agent mode preserves Bot and Classic positions across switches, supports single-flight create/rename/archive, and filters Classic approvals', async () => {
  const apiCalls = []
  const agentSessions = ['cs-1']
  let rev = 1
  const { mod } = loadMod(async (endpoint, payload) => {
    apiCalls.push([endpoint, payload])
    if (endpoint === 'state') {
      return {
        revision: rev,
        modelsKey: 'm1',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1' }, { id: 'b2', name: 'Analyst', sessionId: 'b2' }],
        rooms: [],
        agents: [{ id: 'a1', name: 'DSH Agent', sessions: [...agentSessions], createdAt: 100 }],
        mainBotId: 'b1',
        prefs: {},
      }
    }
    if (endpoint === 'engine-classic-sessions') {
      return {
        sessions: agentSessions.map((id, i) => ({
          id,
          title: id === 'cs-1' ? 'First Classic' : '',
          updatedAt: 1000 + i * 100,
          running: false,
          blank: id !== 'cs-1',
        })),
      }
    }
    if (endpoint === 'agent-session') {
      const nextId = `cs-${agentSessions.length + 1}`
      agentSessions.push(nextId)
      rev += 1
      return { sessionId: nextId }
    }
    if (endpoint === 'agent-rename') {
      return true
    }
    if (endpoint === 'agent-archive') {
      const idx = agentSessions.indexOf(payload.sessionId)
      if (idx >= 0) agentSessions.splice(idx, 1)
      rev += 1
      return true
    }
    return {}
  })

  const team = mod.createTeam()
  // Hydrate initial roster via openSession after triggering pull through refreshClassicSessions.
  await team.actions.refreshClassicSessions()
  team.actions.openSession('b2')
  assert.equal(team.actions.surfaceMode(), 'bot')

  // Switch Bot -> Classic: remembers b2 and lands on cs-1.
  await team.actions.setSurface('agent')
  assert.equal(team.actions.surfaceMode(), 'agent')
  assert.equal(team.actions.isAgentSession('cs-1'), true)

  // Single-flight newAgentSession: two concurrent clicks create only one session.
  const [sA, sB] = await Promise.all([
    team.actions.newAgentSession('a1'),
    team.actions.newAgentSession('a1'),
  ])
  assert.equal(sA, 'cs-2')
  assert.equal(sB, 'cs-2')
  assert.equal(apiCalls.filter(([ep]) => ep === 'agent-session').length, 1)

  // Rename updates immediately.
  await team.actions.renameAgentSession('a1', 'cs-2', 'Refactor notes')

  // Switch Classic -> Bot: returns straight back to remembered b2!
  await team.actions.setSurface('bot')
  assert.equal(team.actions.surfaceMode(), 'bot')

  // Switch Bot -> Classic again: returns straight back to remembered cs-2!
  await team.actions.setSurface('agent')
  assert.equal(team.actions.surfaceMode(), 'agent')

  // Archive active cs-2 falls back to cs-1.
  await team.actions.archiveAgentSession('a1', 'cs-2')
  assert.deepEqual(agentSessions, ['cs-1'])

  // Classic Agent approvals match by sessionId when botId is undefined, excluding Bot/Room/Task approvals.
  const approvals = [
    { id: 'ap-classic', sessionId: 'cs-1', tool: 'bash' },
    { id: 'ap-bot', sessionId: 'b1', botId: 'b1', tool: 'bash' },
    { id: 'ap-room', sessionId: 'r1', roomId: 'r1', tool: 'bash' },
    { id: 'ap-task', sessionId: 'cs-1', taskId: 't1', tool: 'bash' },
  ]
  assert.deepEqual(Array.from(mod.foregroundApprovalsOf(approvals, undefined, 'cs-1'), a => a.id), ['ap-classic'])
  assert.deepEqual(Array.from(mod.foregroundApprovalsOf(approvals, 'b1', 'b1'), a => a.id), ['ap-bot'])
})

async function newClassicSessionFixture({ blank = false, workspaceId = 'work-a', running = false, noAgent = false, laggingList = false, laggingRoster = false } = {}) {
  const calls = []
  const rows = noAgent ? [] : [{ id: 'cs-1', title: blank ? '' : 'Existing conversation', blank, workspaceId, running, updatedAt: 100 }]
  const initialIds = new Set(rows.map(row => row.id))
  const agents = noAgent ? [] : [{ id: 'a1', name: 'MoMo agent', sessions: ['cs-1'] }]
  let sessionSequence = rows.length
  let revision = 1
  let nextFailure = null
  const createRow = (options = {}) => {
    const id = `cs-${++sessionSequence}`
    rows.push({ id, title: '', blank: true, workspaceId: options.workspaceId ?? workspaceId, running: false, updatedAt: 100 + sessionSequence })
    revision += 1
    return id
  }
  const { mod, storage } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') return {
      revision, modelsKey: 'new-session-fixture', bots: [], rooms: [], prefs: {},
      agents: agents.map(agent => ({ ...agent, sessions: agent.sessions.filter(id => !laggingRoster || initialIds.has(id)) })),
    }
    if (endpoint === 'engine-classic-sessions') return {
      sessions: rows.filter(row => !laggingList || initialIds.has(row.id)).map(row => ({ ...row })),
      workspaces: [{ id: 'work-a', name: 'Workspace A' }, { id: 'work-b', name: 'Workspace B' }],
    }
    if (endpoint === 'agent-session' || endpoint === 'add-agent') {
      if (nextFailure) {
        const error = nextFailure
        nextFailure = null
        throw error
      }
      const id = createRow(payload)
      if (endpoint === 'add-agent') {
        const agent = { id: `a${agents.length + 1}`, name: 'MoMo agent', sessions: [id] }
        agents.push(agent)
        return { ...agent, sessions: [...agent.sessions] }
      }
      agents.find(agent => agent.id === payload.agentId).sessions.push(id)
      return { sessionId: id }
    }
    return {}
  })
  const team = mod.createTeam()
  await team.actions.refreshClassicSessions()
  if (!noAgent) team.actions.openAgentSession('cs-1')
  return {
    team, mod, storage, calls, rows, agents,
    bumpRevision: () => { revision += 1 },
    requests: endpoint => calls.filter(([name]) => name === endpoint),
    failNext: () => { nextFailure = new Error('fixture creation failed') },
    shown: () => renderTree(() => ({ type: 'output', props: { shown: team.hooks.useShown(id => id), children: [] } })).props.shown,
  }
}

test('ordinary New session reuses the current or latest blank session after creation while the list lags', async () => {
  const view = await newClassicSessionFixture({ laggingList: true })
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
  for (let click = 0; click < 3; click += 1) {
    assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2', 'repeated clicks keep the empty session already open')
  }
  assert.equal(view.requests('agent-session').length, 1, 'only the first click creates a session')
  view.team.actions.openAgentSession('cs-1')
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2', 'returning from a used session opens the latest empty one')
  assert.equal(view.shown(), 'cs-2')
  assert.equal(view.requests('agent-session').length, 1)
})

test('ordinary New session reuses an existing blank session without creating another', async () => {
  const view = await newClassicSessionFixture({ blank: true })
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-1')
  assert.equal(view.shown(), 'cs-1')
  assert.equal(view.requests('agent-session').length, 0)
})

test('ordinary New session reuses the create result while the state roster still lists only the old sessions', async () => {
  const view = await newClassicSessionFixture({ laggingRoster: true })
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
  await view.team.actions.refreshClassicSessions()
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2', 'a delayed roster must not make the successful create disappear')
  assert.equal(view.shown(), 'cs-2')
  assert.equal(view.requests('agent-session').length, 1)
  assert.equal(view.team.actions.isAgentSession('cs-2'), true, 'a successful create owns its Session before the roster catches up')
  await view.team.actions.setSurface('bot')
  await view.team.actions.setSurface('agent')
  assert.equal(view.shown(), 'cs-2', 'switching modes returns to the new empty Agent session')
  assert.equal(view.requests('agent-session').length, 1)
})

test('top New session and workspace New session share a create for the same effective workspace', async () => {
  const view = await newClassicSessionFixture()
  const results = await Promise.all([
    view.team.actions.newAgentSession('a1'),
    view.team.actions.newAgentSession('a1', { workspaceId: 'work-a' }),
  ])
  assert.deepEqual(results, ['cs-2', 'cs-2'])
  assert.equal(view.requests('agent-session').length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(view.requests('agent-session')[0][1])), { agentId: 'a1', workspaceId: 'work-a' })
})

for (const kind of ['text', 'attachment']) {
  test(`ordinary New session preserves an unsent ${kind} draft instead of reusing its blank session`, async () => {
    const view = await newClassicSessionFixture({ blank: true })
    const file = { name: 'unsent.txt', type: 'text/plain', size: 3 }
    view.mod.keepDraft({
      chatId: 'agent:cs-1', part: 'cs-1', text: kind === 'text' ? 'Keep this unsent text' : '',
      files: kind === 'attachment' ? [{ kind: 'file', file }] : [],
    })
    assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
    assert.equal(view.shown(), 'cs-2')
    const kept = view.mod.takeDraft({ chatId: 'agent:cs-1', part: 'probe', text: '', attached: 0 })
    assert.equal(kept.text, kind === 'text' ? 'Keep this unsent text' : '')
    assert.equal(kept.files.length, kind === 'attachment' ? 1 : 0)
    if (kind === 'attachment') assert.equal(kept.files[0].file, file, 'the original attachment remains available')
    else assert.equal(JSON.parse(view.storage.getItem('ds-bot:drafts'))['agent:cs-1'].text, 'Keep this unsent text')
    assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2', 'the new empty session is reusable')
    assert.equal(view.requests('agent-session').length, 1)
  })
}

test('ordinary New session does not reuse a blank session from another workspace', async () => {
  const view = await newClassicSessionFixture({ blank: true })
  assert.equal(await view.team.actions.newAgentSession('a1', { workspaceId: 'work-b' }), 'cs-2')
  assert.deepEqual(JSON.parse(JSON.stringify(view.requests('agent-session')[0][1])), { agentId: 'a1', workspaceId: 'work-b' })
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2', 'the new workspace becomes the effective workspace')
  assert.equal(view.requests('agent-session').length, 1)
})

test('workspace New session finds an existing blank conversation beyond the latest workspace', async () => {
  const view = await newClassicSessionFixture({ blank: true })
  view.rows.push({ id: 'cs-other', title: 'Other workspace', blank: false, workspaceId: 'work-b', updatedAt: 200 })
  view.agents[0].sessions.push('cs-other')
  view.bumpRevision()
  await view.team.actions.refreshClassicSessions()
  view.team.actions.openAgentSession('cs-other')
  assert.equal(await view.team.actions.newAgentSession('a1', { workspaceId: 'work-a' }), 'cs-1')
  assert.equal(view.requests('agent-session').length, 0)
})

for (const options of [{ agentPreset: 'cordis' }, { draftText: 'Start a separate draft' }]) {
  test(`explicit ${options.agentPreset ? 'Agent preset' : 'draft text'} creates a separate session even when a blank session exists`, async () => {
    const view = await newClassicSessionFixture({ blank: true })
    assert.equal(await view.team.actions.newAgentSession('a1', options), 'cs-2')
    assert.equal(await view.team.actions.newAgentSession('a1', options), 'cs-3')
    assert.equal(view.requests('agent-session').length, 2)
    if (options.agentPreset) assert.equal(view.requests('agent-session')[0][1].agentPreset, 'cordis')
    else {
      const saved = JSON.parse(view.storage.getItem('ds-bot:drafts'))
      assert.equal(saved['agent:cs-2'].text, 'Start a separate draft')
      assert.equal(saved['agent:cs-3'].text, 'Start a separate draft')
    }
  })
}

for (const busy of ['pending send', 'running session']) {
  test(`ordinary New session does not reuse a blank session with a ${busy}`, async () => {
    const view = await newClassicSessionFixture({ blank: true, running: busy === 'running session' })
    if (busy === 'pending send') view.team.actions.noteSent('cs-1')
    assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
    assert.equal(view.shown(), 'cs-2')
    assert.equal(view.requests('agent-session').length, 1)
  })
}

test('concurrent first Agent creation shares one add-agent request and keeps its initial empty session', async () => {
  const view = await newClassicSessionFixture({ noAgent: true })
  const [first, second] = await Promise.all([view.team.actions.addAgent(), view.team.actions.addAgent()])
  assert.equal(view.requests('add-agent').length, 1)
  assert.equal(first.id, second.id)
  assert.equal(first.sessions[0], 'cs-1')
  assert.equal(view.shown(), 'cs-1')
  assert.equal(await view.team.actions.newAgentSession(first.id), 'cs-1')
  assert.equal(view.requests('agent-session').length, 0)
})

test('a failed New session request can be retried and its successful empty session is reused', async () => {
  const view = await newClassicSessionFixture()
  view.failNext()
  await assert.rejects(view.team.actions.newAgentSession('a1'), /fixture creation failed/)
  assert.equal(view.shown(), 'cs-1', 'a failed create leaves the current conversation selected')
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
  assert.equal(await view.team.actions.newAgentSession('a1'), 'cs-2')
  assert.equal(view.requests('agent-session').length, 2, 'one failed request and one successful retry')
})

for (const entry of ['openAgentSession', 'openSession', 'openAgent']) {
  test(`${entry} opens ordinary sessions in Agent mode and preserves both mode selections`, async () => {
    const calls = []
    const { mod, storage } = loadMod(async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'state') return {
        revision: 1, modelsKey: 'm1', mainBotId: 'b1', prefs: {}, rooms: [],
        bots: [{ id: 'b1', name: 'Chief' }, { id: 'b2', name: 'Analyst' }],
        agents: [{ id: 'a1', name: 'MoMo agent', sessions: ['cs-1'] }],
      }
      if (endpoint === 'engine-classic-sessions') return {
        sessions: [{ id: 'cs-1', title: 'Review notes', updatedAt: 100 }],
      }
      return {}
    })
    const team = mod.createTeam()
    const Probe = () => ({ type: 'output', props: {
      shown: team.hooks.useShown(id => id),
      mode: team.hooks.useSurface(value => value.mode),
      children: [],
    } })
    const currentSelection = () => {
      const { shown, mode } = renderTree(Probe).props
      return { shown, mode }
    }
    await team.actions.refreshClassicSessions()
    team.actions.openSession('b2')
    assert.deepEqual(currentSelection(), { shown: 'b2', mode: 'bot' })
    calls.length = 0

    const open = () => team.actions[entry](entry === 'openAgent' ? 'a1' : 'cs-1')
    await open()
    assert.deepEqual(currentSelection(), { shown: 'cs-1', mode: 'agent' })
    assert.equal(team.actions.surfaceMode(), 'agent')
    assert.equal(storage.getItem('ds-bot:surface'), 'agent', 'reloading retains the matching Agent mode')

    await open()
    assert.deepEqual(currentSelection(), { shown: 'cs-1', mode: 'agent' }, 'opening the current session keeps Agent mode')
    assert.deepEqual(calls, [], 'navigation reuses the existing session without creating, deleting, or archiving anything')

    await team.actions.setSurface('bot')
    assert.deepEqual(currentSelection(), { shown: 'b2', mode: 'bot' }, 'returning restores the selected Bot')
    assert.equal(storage.getItem('ds-bot:surface'), 'bot')
    await team.actions.setSurface('agent')
    assert.deepEqual(currentSelection(), { shown: 'cs-1', mode: 'agent' }, 'returning restores the selected Agent session')

    team.actions.openSession('b1')
    assert.deepEqual(currentSelection(), { shown: 'b1', mode: 'bot' }, 'opening a real Bot switches back to Bot mode')
    assert.equal(storage.getItem('ds-bot:surface'), 'bot')
    await team.actions.setSurface('agent')
    await team.actions.setSurface('bot')
    assert.deepEqual(currentSelection(), { shown: 'b1', mode: 'bot' }, 'the newly selected Bot becomes the return destination')
  })
}

test('opening an already shown Agent session repairs a restored mixed Bot view', async () => {
  const { mod, storage } = loadMod(async endpoint => {
    if (endpoint === 'state') return {
      revision: 1, modelsKey: 'm1', mainBotId: 'b1', prefs: {}, rooms: [],
      bots: [{ id: 'b1', name: 'Chief' }, { id: 'b2', name: 'Analyst' }],
      agents: [{ id: 'a1', name: 'MoMo agent', sessions: ['cs-1'] }],
    }
    if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 'cs-1', updatedAt: 100 }] }
    return {}
  })
  const team = mod.createTeam()
  const Probe = () => ({ type: 'output', props: {
    shown: team.hooks.useShown(id => id),
    mode: team.hooks.useSurface(value => value.mode),
    children: [],
  } })
  await team.actions.refreshClassicSessions()
  team.actions.openSession('b2')
  team.actions.landOn('cs-1')
  assert.equal(renderTree(Probe).props.shown, 'cs-1')
  team.actions.openAgentSession('cs-1')
  assert.equal(renderTree(Probe).props.mode, 'agent')
  assert.equal(renderTree(Probe).props.shown, 'cs-1')
  assert.equal(storage.getItem('ds-bot:surface'), 'agent')
  await team.actions.setSurface('bot')
  assert.equal(renderTree(Probe).props.shown, 'b2')
})

test('drafting an automation selects a new session in the current workspace without sending or creating a task', async () => {
  const oldSession = 'current-session'
  const newSession = 'new-automation-session'
  const workspaceId = 'selected-workspace'
  const calls = []
  let created = false
  const { mod, storage } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') return {
      revision: created ? 2 : 1, modelsKey: 'fixture', bots: [], rooms: [], prefs: {},
      agents: [{ id: 'a1', sessions: created ? [oldSession, newSession] : [oldSession] }],
    }
    if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: oldSession, workspaceId, updatedAt: 1 }] }
    if (endpoint === 'agent-session') {
      created = true
      return { sessionId: newSession }
    }
    return {}
  })
  const team = mod.createTeam()
  await team.actions.setSurface('agent')
  await team.actions.refreshClassicSessions()
  team.actions.openAgentSession(oldSession)
  const originalDraft = { part: oldSession, text: 'Leave this conversation alone' }
  const existing = { [`agent:${oldSession}`]: originalDraft }
  storage.setItem('ds-bot:drafts', JSON.stringify(existing))
  calls.length = 0

  assert.equal(await team.actions.startAutomationDraft(), newSession)
  const createRequests = calls.filter(([endpoint]) => !['state', 'engine-classic-sessions'].includes(endpoint))
  assert.deepEqual(structuredClone(createRequests), [['agent-session', { agentId: 'a1', workspaceId, agentPreset: 'standard' }]])
  const persisted = JSON.parse(storage.getItem('ds-bot:drafts'))
  assert.deepEqual(persisted[`agent:${oldSession}`], originalDraft)
  assert.equal(persisted[`agent:${newSession}`].part, newSession)
  assert.match(persisted[`agent:${newSession}`].text, /help me set up an automation.*wait for my confirmation/i)

  const CurrentSession = () => ({ type: 'output', props: { children: [team.hooks.useShown(id => id)] } })
  assert.deepEqual(renderTree(CurrentSession).props.children, [newSession])
})

for (const surfaceMode of ['bot', 'agent']) {
  test(`creating a plugin from ${surfaceMode} settings opens an unsent Cordis draft and closes settings only after creation`, async () => {
    const calls = []
    const oldSession = 'existing-agent-session'
    const newSession = 'plugin-creator-session'
    const workspaceId = 'chosen-workspace'
    let created = false
    const { mod, storage } = loadMod(async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'state') return {
        revision: created ? 2 : 1, modelsKey: 'fixture', prefs: {}, rooms: [],
        bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1' }], mainBotId: 'b1',
        agents: [{ id: 'a1', sessions: created ? [oldSession, newSession] : [oldSession] }],
      }
      if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: oldSession, workspaceId, updatedAt: 1 }] }
      if (endpoint === 'agent-session') { created = true; return { sessionId: newSession } }
      return {}
    })
    const team = mod.createTeam()
    await team.actions.refreshClassicSessions()
    team.actions.openSession('b1')
    if (surfaceMode === 'agent') {
      await team.actions.setSurface('agent')
      team.actions.openAgentSession(oldSession)
    }
    team.actions.openSettings('plugins')
    const Probe = () => ({ type: 'output', props: { settings: team.hooks.useUi(value => value.settings), shown: team.hooks.useShown(value => value), children: [] } })
    assert.equal(renderTree(Probe).props.settings.page, 'plugins')
    const originalDraft = { part: oldSession, text: 'Keep my existing draft' }
    storage.setItem('ds-bot:drafts', JSON.stringify({ [`agent:${oldSession}`]: originalDraft }))
    calls.length = 0

    assert.equal(await team.actions.startPresetCreator({ draft: true }), newSession)
    assert.equal(team.actions.surfaceMode(), 'agent')
    assert.equal(renderTree(Probe).props.settings, null)
    assert.equal(renderTree(Probe).props.shown, newSession)
    assert.deepEqual(structuredClone(calls.filter(([endpoint]) => !['state', 'engine-classic-sessions'].includes(endpoint))), [
      ['agent-session', { agentId: 'a1', workspaceId, agentPreset: 'cordis' }],
    ], 'creation must not send a message or run an agent turn')
    const drafts = JSON.parse(storage.getItem('ds-bot:drafts'))
    assert.deepEqual(drafts[`agent:${oldSession}`], originalDraft)
    assert.equal(drafts[`agent:${newSession}`].part, newSession)
    assert.match(drafts[`agent:${newSession}`].text, /help me create a MoMo agent plugin.*ask what it should do/i)
    await team.actions.setSurface('bot')
    assert.equal(renderTree(Probe).props.shown, 'b1', 'the Bot selection survives plugin creation')
  })
}

test('a failed or read-only plugin creation keeps the settings dialog open', async () => {
  for (const readOnly of [false, true]) {
    const calls = []
    const { mod } = loadMod(async endpoint => {
      calls.push(endpoint)
      if (endpoint === 'state') return {
        revision: 1, modelsKey: 'fixture', prefs: {}, bots: [], rooms: [], readOnly,
        agents: [{ id: 'a1', sessions: ['s1'] }],
      }
      if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 's1', updatedAt: 1 }] }
      if (endpoint === 'agent-session') throw new Error('fixture creation failed')
      return {}
    })
    const team = mod.createTeam()
    await team.actions.refreshClassicSessions()
    team.actions.openSettings('plugins')
    if (readOnly) {
      assert.equal(await team.actions.startPresetCreator({ draft: true }), undefined)
      assert.ok(!calls.includes('agent-session'))
    } else {
      await assert.rejects(team.actions.startPresetCreator({ draft: true }), /fixture creation failed/)
    }
    const Probe = () => ({ type: 'output', props: { settings: team.hooks.useUi(value => value.settings), children: [] } })
    assert.equal(renderTree(Probe).props.settings.page, 'plugins')
  }
})

test('SlotErrorBoundary isolates a throwing shell.overlay plugin with Retry', () => {
  const { mod } = loadMod()
  const Broken = () => { throw new Error('overlay exploded') }
  const tree = renderTree(mod.SlotErrorBoundary, {
    slotName: 'shell.overlay:broken',
    resetKey: 'broken',
    children: [{ type: Broken, props: {} }],
  })
  const alerts = findAll(tree, node => node.props?.role === 'alert')
  assert.equal(alerts.length, 1)
  const retryBtns = findAll(tree, node => node.type === 'button' && node.props?.children?.includes('Retry'))
  assert.equal(retryBtns.length, 1)
})

test('Retry reloads a rejected lazy module instead of reusing its cached rejection', () => {
  let reloads = 0
  const { mod } = loadMod(undefined, { location: { reload: () => { reloads++ } } })
  const boundary = new mod.SlotErrorBoundary({ slotName: 'agent:automations', resetKey: 'automations' })
  const error = new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1/assets/old.js')
  boundary.state = { ...boundary.state, ...mod.SlotErrorBoundary.getDerivedStateFromError(error) }
  boundary.componentDidCatch(error)
  findAll(boundary.render(), node => node.type === 'button')[0].props.onClick()
  assert.equal(reloads, 1)
})

test('Retry keeps ordinary rendering errors local to their slot', () => {
  let reloads = 0
  const { mod } = loadMod(undefined, { location: { reload: () => { reloads++ } } })
  const boundary = new mod.SlotErrorBoundary({ slotName: 'shell.overlay:broken', resetKey: 'broken' })
  const error = new TypeError('Cannot read properties of undefined')
  boundary.state = { ...boundary.state, ...mod.SlotErrorBoundary.getDerivedStateFromError(error) }
  boundary.componentDidCatch(error)
  findAll(boundary.render(), node => node.type === 'button')[0].props.onClick()
  assert.equal(reloads, 0)
  assert.equal(boundary.state.failed, false)
})

test('createLocale persists user language overrides, updates active translations live, and notifies listeners', () => {
  const { mod } = loadMod()
  const store = new Map()
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  }
  const locale = mod.createLocale('en-US', { storage })
  locale.register('ds-bot', 'zh', { Language: '语言' })
  locale.register('ds-bot', 'ja', { Language: '言語' })
  const translate = locale.bind('ds-bot')
  assert.equal(locale.getLocale().active, 'en')
  assert.equal(locale.getLocale().preference, 'auto')
  assert.equal(translate('Language'), 'Language')

  const seen = []
  const off = locale.subscribe(next => seen.push(`${next.preference}:${next.active}`))
  locale.setLocale('zh')
  assert.equal(store.get(mod.LANGUAGE_STORAGE_KEY), 'zh')
  assert.equal(translate('Language'), '语言')

  // Restoring from storage keeps user preference across reloads.
  const reloaded = mod.createLocale('en-US', { storage })
  assert.equal(reloaded.getLocale().active, 'zh')
  assert.equal(reloaded.getLocale().preference, 'zh')

  locale.setLocale('auto')
  assert.equal(store.has(mod.LANGUAGE_STORAGE_KEY), false)
  assert.equal(translate('Language'), 'Language')
  off()
  assert.deepEqual(seen, ['zh:zh', 'auto:en'])
})

test('matchProviderId auto-matches major model providers from provider name or model family', () => {
  const { mod } = loadMod()
  assert.equal(mod.matchProviderId({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }), 'deepseek')
  assert.equal(mod.matchProviderId({ provider: 'custom-proxy', model: 'claude-sonnet-4-5' }), 'anthropic')
  assert.equal(mod.matchProviderId({ provider: 'custom', name: 'GPT-5' }), 'openai')
  assert.equal(mod.matchProviderId({ providerName: 'Google AI', model: 'gemini-2.5-pro' }), 'google')
  assert.equal(mod.matchProviderId({ provider: 'xai', model: 'grok-3' }), 'xai')
  assert.equal(mod.matchProviderId({ provider: 'dashscope', model: 'qwen3-coder' }), 'qwen')
  assert.equal(mod.matchProviderId({ provider: 'moonshot', model: 'kimi-k2' }), 'kimi')
  assert.equal(mod.matchProviderId({ provider: 'bigmodel', model: 'glm-4.7' }), 'zhipu')
  assert.equal(mod.matchProviderId({ provider: 'minimax', model: 'MiniMax-M1' }), 'minimax')
  assert.equal(mod.matchProviderId({ provider: 'mistral', model: 'codestral' }), 'mistral')
  assert.equal(mod.matchProviderId({ provider: 'ollama', model: 'llama-3.3' }), 'ollama')
  assert.equal(mod.matchProviderId({ provider: 'my-local-lab', model: 'tiny-custom-7b' }), null)

  // DeepSeek provider logo uses official whale geometry centered in a square viewBox.
  const dsSvg = mod.ProviderLogo({ provider: 'deepseek', size: 18 })
  assert.equal(dsSvg.type, 'svg')
  assert.equal(dsSvg.props.width, 18)
  assert.equal(dsSvg.props.height, 18)
  assert.equal(dsSvg.props.viewBox, '-0.5 -3.56 24.16 24.16')
})

test('ClassicSidebar exposes a New session row and hover Rename/Archive; ClassicHeader stays quiet on blank sessions and offers menu on named ones', () => {
  const { mod } = loadMod()
  const openedMenus = []
  const renamed = []
  const archived = []
  const created = []
  const pages = []
  const workspaceDialogs = []
  const addedWorkspaces = []
  const actions = {
    openAgentSession: () => {},
    newAgentSession: id => { created.push(id); return Promise.resolve('s-new') },
    beginAgentRename: id => renamed.push(id),
    archiveAgentSession: (aid, sid) => { archived.push([aid, sid]); return Promise.resolve() },
    openMenu: menu => openedMenus.push(menu),
    toggleSidebar: () => {},
    openAgentPage: id => pages.push(id),
    openAgentWorkspace: onAdded => workspaceDialogs.push(onAdded),
    addAgentWorkspace: path => addedWorkspaces.push(path),
  }
  const agent = { id: 'a1', name: 'DSH Agent', sessions: ['s-blank', 's-named', 's-untitled', 's-turns'] }
  const roster = { agents: [agent], agentsById: { a1: agent }, readOnly: false }
  const sessions = {
    ids: ['s-blank', 's-named', 's-untitled', 's-turns'],
    byId: {
      's-blank': { id: 's-blank', title: 'workspace-folder', blank: true, updatedAt: 400, retainedBy: { mainView: 1 } },
      's-named': { id: 's-named', title: 'Audit logs', blank: false, updatedAt: 300, retainedBy: { mainView: 0 } },
      's-untitled': { id: 's-untitled', title: '', blank: false, updatedAt: 200, retainedBy: { mainView: 0 } },
      's-turns': { id: 's-turns', title: '', blank: true, projectionValues: { turnOutline: [{ id: 't1' }] }, updatedAt: 100, retainedBy: { mainView: 0 } },
    },
  }
  const useRoster = sel => sel(roster)
  const useSessions = sel => sel(sessions)
  const useSessionStatus = sel => sel(new Map())
  const useUi = sel => sel({ renameAgent: null })

  const sidebar = renderTree(mod.ClassicSidebar, { useRoster, useSessions, useSessionStatus, useUi, actions, wide: true })
  const [navigation] = findAll(sidebar, n => n.type === 'nav' && n.props['aria-label'] === 'MoMo agent navigation')
  const navigationButtons = findAll(navigation, n => n.type === 'button')
  assert.equal(navigationButtons.length, 2, 'navigation offers Scheduled tasks followed by Add project workspace')
  assert.deepEqual(navigationButtons[0].props.children[1].props.children, ['Scheduled tasks'])
  navigationButtons[0].props.onClick()
  assert.deepEqual(pages, ['automations'])
  assert.deepEqual(navigationButtons[1].props.children[1].props.children, ['Add project workspace'])
  assert.equal(navigationButtons[1].props['aria-haspopup'], 'dialog')
  navigationButtons[1].props.onClick()
  assert.equal(workspaceDialogs.length, 1)
  assert.equal(typeof workspaceDialogs[0], 'function')
  assert.deepEqual(addedWorkspaces, [], 'opening the dialog must not add a workspace directly')
  const readOnlySidebar = renderTree(mod.ClassicSidebar, {
    useRoster: sel => sel({ ...roster, readOnly: true }), useSessions, useSessionStatus, useUi, actions, wide: true,
  })
  assert.equal(findAll(readOnlySidebar, n => n.type === 'button' && n.props['aria-haspopup'] === 'dialog').length, 0, 'read-only navigation hides Add project workspace')
  const [brand] = findAll(sidebar, n => n.props?.className === 'dsb-classic-brand')
  assert.deepEqual(findAll(brand, n => n.props?.className === 'dsb-classic-brand-name')[0].props.children, ['MoMo agent'])
  const [logo] = findAll(brand, n => n.type === 'svg')
  assert.equal(logo.props.viewBox, '0 0 64 64')
  assert.equal(findAll(logo, n => n.type === 'circle').length, 2)
  const newBtn = findAll(sidebar, n => n.type === 'button' && n.props?.className === 'dsb-classic-new')
  assert.equal(newBtn.length, 1, 'wide ClassicSidebar renders the full-width New session action')
  newBtn[0].props.onClick()
  assert.deepEqual(created, ['a1'])

  const rows = findAll(sidebar, n => n.props?.role === 'listitem')
  assert.equal(rows.length, 4)
  // Blank session displays "New session" rather than raw workspace folder title.
  const blankTitle = findAll(rows[0], n => n.props?.className === 'dsb-classic-title')[0]
  assert.deepEqual(blankTitle.props.children, ['New session'])
  // Every session row exposes Rename + Archive icon buttons.
  const rowActs = findAll(rows[1], n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-classic-act'))
  assert.equal(rowActs.length, 2)
  rowActs[0].props.onClick({ stopPropagation() {} })
  rowActs[1].props.onClick({ stopPropagation() {} })
  assert.deepEqual(renamed, ['s-named'])
  assert.deepEqual(archived, [['a1', 's-named']])

  // Blank session ClassicHeader renders a quiet borderless DSH header bar with ZERO action buttons or floating pill.
  const blankHeader = renderTree(mod.ClassicHeader, { sessionId: 's-blank', agent, useSessions, useSessionStatus, useUi, actions })
  assert.equal(blankHeader.type, 'header')
  assert.equal(blankHeader.props['data-blank'], '')
  assert.equal(findAll(blankHeader, n => String(n.props?.className ?? '').includes('bt-pill')).length, 0, 'ClassicHeader must not render MoMo bot floating pill')
  assert.equal(findAll(blankHeader, n => n.type === 'button').length, 0, 'blank ClassicHeader shows no noisy action buttons')

  // Named session ClassicHeader renders a flat DSH header bar with a subtle More button opening the agent-session menu.
  const namedHeader = renderTree(mod.ClassicHeader, { sessionId: 's-named', agent, useSessions, useSessionStatus, useUi, actions })
  assert.equal(namedHeader.type, 'header')
  assert.equal(namedHeader.props.className, 'dsb-classic-bar')
  assert.equal(findAll(namedHeader, n => String(n.props?.className ?? '').includes('bt-pill')).length, 0)
  const moreBtns = findAll(namedHeader, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-classic-bar-more'))
  assert.equal(moreBtns.length, 1)
  moreBtns[0].props.onClick({ stopPropagation() {}, clientX: 200, clientY: 40 })
  assert.equal(openedMenus.length, 1)
  assert.equal(openedMenus[0].kind, 'agent-session')
  assert.equal(openedMenus[0].id, 's-named')

  // Untitled populated sessions (and sessions with turn outline) also expose the More menu.
  const untitledHeader = renderTree(mod.ClassicHeader, { sessionId: 's-untitled', agent, useSessions, useSessionStatus, useUi, actions })
  assert.equal(findAll(untitledHeader, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-classic-bar-more')).length, 1)
  const turnsHeader = renderTree(mod.ClassicHeader, { sessionId: 's-turns', agent, useSessions, useSessionStatus, useUi, actions })
  assert.equal(findAll(turnsHeader, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-classic-bar-more')).length, 1)
})

test('createPluginRuntime service stack handles out-of-order disposal without resurrecting disposed providers', () => {
  const { mod } = loadMod()
  const runtime = mod.createPluginRuntime()
  const releaseA = runtime.provide('svc', 'A')
  const releaseB = runtime.provide('svc', 'B')
  const releaseC = runtime.provide('svc', 'C')
  assert.equal(runtime.get('svc'), 'C')
  releaseB()
  assert.equal(runtime.get('svc'), 'C')
  releaseC()
  assert.equal(runtime.get('svc'), 'A', 'disposing C after B must restore A, never disposed B')
  releaseA()
  assert.equal(runtime.get('svc'), undefined)
})

test('Bot conversations preserve navigation through new parts and keep running state, visits and search targets independent', async () => {
  let revision = 1
  let part = 'project-2'
  const calls = []
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') return {
      revision, modelsKey: 'm', mainBotId: 'bot', rooms: [], agents: [], prefs: {},
      bots: [{ id: 'bot', name: 'Writer', sessionId: 'main', parts: ['bot'], conversations: [
        { id: 'bot', botId: 'bot', title: 'Main conversation', sessionId: 'main', parts: ['bot'], isMain: true },
        { id: 'project', botId: 'bot', title: 'Project', sessionId: part, parts: ['project-1', ...(part === 'project-3' ? ['project-2'] : [])], workDir: '/project' },
      ] }],
      work: { bots: { bot: { since: 1, tool: 'bash' } }, sessions: { [part]: { sessionId: part, since: 1, tool: 'bash' } }, turns: { [part]: 1 } },
    }
    return {}
  })
  const team = mod.createTeam()
  const snapshot = () => {
    let value
    renderTree(() => {
      value = {
        shown: team.hooks.useShown(next => next),
        status: team.hooks.useSessionStatus(next => Object.fromEntries(next)),
        ui: team.hooks.useUi(next => next),
      }
      return null
    })
    return value
  }
  await team.actions.refreshClassicSessions()
  team.actions.openConversation('bot', 'project')
  assert.equal(snapshot().shown, 'project-2')
  assert.equal(snapshot().status.main?.running === true, false)
  assert.equal(snapshot().status['project-2'].running, true)
  await team.actions.stopChat('bot', 'project-2')
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(([endpoint]) => endpoint === 'stop-chat')[1])), { botId: 'bot', sessionId: 'project-2' })
  part = 'project-3'
  revision += 1
  await team.actions.refreshClassicSessions()
  assert.equal(snapshot().shown, 'project-3')
  assert.equal(snapshot().status['project-2'].running, false)
  team.actions.landOn('bot', { kind: 'bot', id: 'project', botId: 'bot', conversationId: 'project', sessionId: 'project-2' })
  assert.equal(snapshot().shown, 'project-3')
  team.actions.openSession('bot')
  assert.equal(snapshot().shown, 'main')
  team.actions.openSession('project-1')
  assert.equal(snapshot().shown, 'project-3')
  team.actions.openConversationSearch({ botId: 'bot' })
  team.actions.openConversationHit({ botId: 'bot', conversationId: 'bot', sessionId: 'bot' })
  assert.equal(snapshot().shown, 'main')
  assert.equal(snapshot().ui.conversationSearch.botId, 'bot')
  team.actions.beginVisit('main')
  const mainSeen = snapshot().ui.visits.main.seen
  team.actions.beginVisit('project-3')
  team.actions.endVisit('project-3')
  team.actions.beginVisit('main')
  assert.equal(snapshot().ui.visits.main.seen, mainSeen)
})

for (const initialMode of ['bot', 'agent']) {
  test(`new Bot conversations create without a title and open after the roster refresh from ${initialMode} mode`, { timeout: 5000 }, async t => {
    const calls = []
    let created = false
    let releaseCreation, releaseRefresh, refreshStarted
    const creationGate = new Promise(resolve => { releaseCreation = resolve })
    const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
    const refreshRequested = new Promise(resolve => { refreshStarted = resolve })
    t.after(() => { releaseCreation(); releaseRefresh() })
    const originalConversations = [
      { id: 'bot', botId: 'bot', title: 'Main conversation', sessionId: 'bot-main', parts: ['bot'], isMain: true },
      { id: 'project', botId: 'bot', title: 'Project', sessionId: 'project-current', parts: ['project-old'], workDir: '/project' },
    ]
    const { mod, storage } = loadMod(async (endpoint, payload) => {
      calls.push([endpoint, payload])
      if (endpoint === 'state') {
        if (created) { refreshStarted(); await refreshGate }
        return {
          revision: created ? 2 : 1, modelsKey: 'fixture', prefs: {}, mainBotId: 'bot', rooms: [],
          bots: [{ id: 'bot', name: 'Writer', sessionId: 'bot-main', parts: ['bot'], conversations: [
            ...originalConversations,
            ...(created ? [{ id: 'fresh-conversation', botId: 'bot', title: 'New conversation', sessionId: 'fresh-session', parts: [] }] : []),
          ] }],
          agents: [{ id: 'a1', name: 'MoMo agent', sessions: ['cs-1'] }],
        }
      }
      if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 'cs-1', title: 'Agent history', updatedAt: 1 }] }
      if (endpoint === 'bot-conversation-create') {
        await creationGate
        created = true
        return { conversation: { id: 'fresh-conversation', sessionId: 'fresh-session' } }
      }
      return {}
    })
    const team = mod.createTeam()
    const Probe = () => ({ type: 'output', props: {
      shown: team.hooks.useShown(value => value),
      editor: team.hooks.useUi(value => value.conversationEditor),
      roster: team.hooks.useRoster(value => value),
      children: [],
    } })
    const snapshot = () => renderTree(Probe).props
    await team.actions.refreshClassicSessions()
    team.actions.openConversation('bot', 'project')
    if (initialMode === 'agent') await team.actions.setSurface('agent')
    const previousSession = snapshot().shown
    const drafts = {
      bot: { part: 'bot-main', text: 'Keep my main draft' },
      project: { part: 'project-current', text: 'Keep my project draft' },
      'agent:cs-1': { part: 'cs-1', text: 'Keep my Agent draft' },
    }
    storage.setItem('ds-bot:drafts', JSON.stringify(drafts))
    calls.length = 0

    const pending = team.actions.newBotConversation('bot')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(structuredClone(calls), [['bot-conversation-status', { botId: 'bot' }], ['bot-conversation-create', { botId: 'bot' }]])
    assert.equal(snapshot().editor == null, true, 'ordinary creation does not open a naming dialog')
    assert.equal(snapshot().shown, previousSession, 'the current conversation remains visible while creation is pending')

    releaseCreation()
    await refreshRequested
    assert.equal(snapshot().shown, previousSession, 'navigation waits for the new conversation to enter the roster')
    assert.equal(snapshot().editor == null, true)
    releaseRefresh()
    await pending

    assert.equal(snapshot().shown, 'fresh-session', 'the returned session opens without a separate name submission')
    assert.equal(team.actions.surfaceMode(), 'bot')
    assert.equal(snapshot().editor == null, true)
    assert.deepEqual(structuredClone(snapshot().roster.bots[0].conversations.filter(row => row.id !== 'fresh-conversation')), originalConversations)
    assert.deepEqual(JSON.parse(storage.getItem('ds-bot:drafts')), drafts, 'creating a conversation preserves existing Bot and Agent drafts')
    assert.deepEqual(structuredClone(calls.filter(([endpoint]) => !['state', 'engine-classic-sessions', 'bot-conversation-status'].includes(endpoint))), [
      ['bot-conversation-create', { botId: 'bot' }],
    ], 'creation does not send messages or modify existing histories')
    team.actions.openConversation('bot', 'project')
    assert.equal(snapshot().shown, 'project-current')
    await team.actions.setSurface('agent')
    assert.equal(snapshot().shown, 'cs-1', 'the previous Agent conversation remains available')
  })
}

test('new Bot conversations in a folder and conversation branches retain their editor without creating a session', async () => {
  const calls = []
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') return {
      revision: 1, modelsKey: 'fixture', prefs: {}, mainBotId: 'bot', rooms: [], agents: [],
      bots: [{ id: 'bot', name: 'Writer', sessionId: 'bot-main' }],
    }
    return {}
  })
  const team = mod.createTeam()
  const Probe = () => ({ type: 'output', props: { editor: team.hooks.useUi(value => value.conversationEditor), children: [] } })
  await team.actions.refreshClassicSessions()
  calls.length = 0
  for (const options of [{ withFolder: true }, { fromSessionId: 'bot-main' }]) {
    await team.actions.newBotConversation('bot', options)
    assert.deepEqual(structuredClone(renderTree(Probe).props.editor), { botId: 'bot', ...options })
    assert.deepEqual(calls, [], 'advanced creation waits for the explicit editor submission')
    team.actions.closeConversationEditor()
  }
})

async function emptyBotSessionFixture() {
  const calls = []
  const conversations = [{ id: 'bot', botId: 'bot', title: 'Main', sessionId: 'bot-main', parts: [], isMain: true }]
  let revision = 1
  let sequence = 0
  const { mod, storage } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') return {
      revision, modelsKey: 'empty-bot-fixture', prefs: {}, mainBotId: 'bot', rooms: [],
      bots: [{ id: 'bot', name: 'Writer', sessionId: 'bot-main', conversations: conversations.map(row => ({ ...row })) }],
      agents: [{ id: 'a1', name: 'MoMo agent', sessions: ['cs-1'] }],
    }
    if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 'cs-1', blank: true, updatedAt: 1 }] }
    if (endpoint === 'bot-conversation-status') return { conversations: conversations.map(row => ({
      id: row.id, sessionId: row.sessionId, blank: !row.isMain, running: false,
    })) }
    if (endpoint === 'bot-conversation-create') {
      sequence += 1
      const conversation = { id: `chat-${sequence}`, botId: 'bot', sessionId: `part-${sequence}`, title: 'New conversation', parts: [], createdAt: sequence }
      conversations.push(conversation)
      revision += 1
      return { conversation }
    }
    return {}
  })
  const team = mod.createTeam()
  await team.actions.refreshClassicSessions()
  team.actions.openSession('bot-main')
  return {
    team, mod, storage,
    creates: () => calls.filter(([endpoint]) => endpoint === 'bot-conversation-create'),
    shown: () => renderTree(() => ({ type: 'output', props: { value: team.hooks.useShown(id => id), children: [] } })).props.value,
  }
}

for (const mode of ['bot', 'agent']) test(`desktop Bot New reuses the empty session across completed clicks from ${mode} mode`, async () => {
  const view = await emptyBotSessionFixture()
  if (mode === 'agent') await view.team.actions.setSurface('agent')
  await Promise.all([view.team.actions.newBotConversation('bot'), view.team.actions.newBotConversation('bot')])
  for (let click = 0; click < 3; click += 1) await view.team.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 1)
  assert.equal(view.shown(), 'part-1')
  assert.equal(view.team.actions.surfaceMode(), 'bot')
})

for (const reason of ['pending send', 'draft', 'attachment']) test(`desktop Bot New preserves a session with ${reason}`, async () => {
  const view = await emptyBotSessionFixture()
  await view.team.actions.newBotConversation('bot')
  if (reason === 'pending send') view.team.actions.noteSent('part-1')
  if (reason === 'draft' || reason === 'attachment') view.mod.keepDraft({
    chatId: 'chat-1', part: 'part-1', text: reason === 'draft' ? 'Keep my draft' : '',
    files: reason === 'attachment' ? [{ kind: 'file', file: { name: 'unsent.txt' } }] : [],
  })
  await view.team.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 2)
  assert.equal(view.shown(), 'part-2')
  await view.team.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 2, 'the fresh empty conversation is reused')
  if (reason === 'draft') assert.equal(JSON.parse(view.storage.getItem('ds-bot:drafts'))['chat-1'].text, 'Keep my draft')
  if (reason === 'attachment') assert.equal(view.mod.takeDraft({ chatId: 'chat-1', part: 'part-1', text: '', attached: 0 }).files[0].file.name, 'unsent.txt')
})
