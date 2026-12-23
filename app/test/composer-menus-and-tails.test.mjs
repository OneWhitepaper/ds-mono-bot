import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const deepViewReact = fileURLToPath(import.meta.resolve('deep-view/react'))

const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts }) => ({ type: 'bubbles', props: { texts, children: texts } })
    export const ThinkingRow = ({ text }) => ({ type: 'thinking', props: { text, children: [text] } })
    export const AgentActivityRow = ({ items }) => ({ type: 'agent-activity', props: { items, children: items ?? [] } })
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { className: 'bt-new-sep', children: [] } })
    export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && Number.isFinite(time) && time > visit.seen && time <= visit.entered
    export const ChatRows = (props) => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = () => null
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = () => null
    export const isBotTool = () => false
  `,
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const WidgetDock = () => null\nexport const AnsweredReply = () => null\nexport const ViewCard = () => null\n',
  'model-menu.js': 'export const useAgentModels = () => [false, async () => [], null]\nexport const ModelChoiceDock = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = props => globalThis.__testRenderModelMenu ? ({ type: "model-menu-test", props: { ...props, children: [] } }) : null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    export const FishLogo = ({ size, className }) => ({ type: 'fish-logo', props: { size, className, children: [] } })
    export const MarkdownText = ({ text }) => ({ type: 'markdown', props: { text, children: [text] } })
    export const JsonBlock = ({ value }) => ({ type: 'json-block', props: { value, children: [] } })
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
}

const entryCode = `
  export { activeComposerTrigger, applyTriggerText, buildSlashCommands, buildComposerMenuItems, ComposerMenu } from './ui/src/composer-menus.js'
  export { foregroundApprovalsOf, ApprovalDock } from './ui/src/approval-dock.js'
  export { NativeAgentDock, planModeActive } from './ui/src/native-agent-controls.js'
  export { matchGlobalShortcut, ShortcutsDialog } from './ui/src/shortcuts.js'
  export { AgentWorkspaceDialog } from './ui/src/agent-workspace-dialog.js'
  export { extractTurnFacts, buildSessionRows } from './ui/src/session-transcript.js'
  export { SessionTranscript } from './ui/src/session-chat.js'
  export { Chat } from './ui/src/chat.js'
  export { latestRetryableFailure } from './ui/src/chat-transcript.js'
  export { createTeam } from './ui/src/team.js'
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
  export { forgetKeptFiles } from '../ds-bot/src/client/draft-keep.js'
  export { STORAGE } from '../ds-bot/src/client/storage.js'
  export { PASTE_LIMIT } from '../ds-bot/src/client/paste-card.js'
  export { ensureLocale, installLocale } from '../ds-bot/src/client/i18n.js'
  export { createLocale } from './ui/src/locale.js'
  export { mentionSpans } from '../ds-bot/src/shared/mentions.js'
  export { pluginMentionItems } from './ui/src/plugin-references.js'
  export { tokenizeUserText } from './ui/src/user-text.js'
  export { contextPresentation } from './ui/src/context-row.js'
  export { SubagentComposer } from './ui/src/composer-area.js'
  export { RuntimeOptionsSettings } from './ui/src/runtime-options.js'
  export { PluginUpdates, checkPluginVersions } from './ui/src/plugin-updates.js'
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
    name: 'chunk2-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /^deep-view\/react$/ }, () => ({ path: deepViewReact }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'chunk2-stub' }
      })
      bundler.onResolve({ filter: /^(\.\/|\.\.\/)(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        const directory = args.resolveDir.replace(/\\/g, '/')
        if (!directory.endsWith('/ds-bot/src/client') && !(directory.endsWith('/ds-bot/src/client/workflows') && args.path === '../api.js')) return null
        return { path: args.path.split('/').pop(), namespace: 'chunk2-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'chunk2-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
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
const field = {
  style: {}, dataset: {}, children: [], clientWidth: 0,
  scrollHeight: 0, selectionStart: 0, selectionEnd: 0, focused: false,
  focus() { this.focused = true },
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
  closest: () => null, contains: () => false, querySelector: () => null,
  addEventListener() {}, removeEventListener() {}, abort() {},
  get controller() { return this },
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const MEMO_TYPE = Symbol.for('react.memo')
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: effect, useLayoutEffect: effect,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'id' })).id,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

const portalTargets = []
const storageMap = new Map()
const winListeners = new Map()
class FakeFile {
  constructor(parts, name, opts = {}) {
    this.parts = parts
    this.name = name
    this.type = opts.type ?? ''
    this.textContent = parts.map(p => String(p)).join('')
    this.size = Buffer.byteLength(this.textContent, 'utf8')
  }
  async arrayBuffer() { return new TextEncoder().encode(this.textContent).buffer }
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  __testCall: async () => ({}),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, target) => { portalTargets.push(target); return node } }
    throw new Error(`unexpected require ${name}`)
  },
  File: FakeFile,
  AbortController,
  TextDecoder,
  URL,
  URLSearchParams,
  Blob,
  atob,
  TextEncoder,
  btoa: str => Buffer.from(str, 'binary').toString('base64'),
  localStorage: {
    getItem: key => storageMap.get(key) ?? null,
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
  },
  window: {
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type)
      if (list) winListeners.set(type, list.filter(item => item !== fn))
    },
    innerHeight: 800,
  },
  document: {
    body: { toggleAttribute() {}, removeAttribute() {} },
    visibilityState: 'visible',
    addEventListener() {}, removeEventListener() {},
    documentElement: { addEventListener() {}, removeEventListener() {} },
  },
  navigator: { language: 'en', platform: 'MacIntel' },
  console: { error() {}, warn() {}, log() {} },
  setTimeout: () => 0, clearTimeout() {},
  setInterval: () => 0, clearInterval() {},
  requestAnimationFrame: fn => { fn(); return 0 },
  cancelAnimationFrame() {},
  performance: { now: () => 0 },
  fetch: async () => ({ ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => Promise.resolve() }) } }),
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  activeComposerTrigger,
  applyTriggerText,
  buildComposerMenuItems,
  foregroundApprovalsOf,
  ApprovalDock,
  NativeAgentDock,
  planModeActive,
  matchGlobalShortcut,
  ShortcutsDialog,
  AgentWorkspaceDialog,
  extractTurnFacts,
  buildSessionRows,
  SessionTranscript,
  Chat,
  createTeam,
  applyFrame,
  emptyLog,
  forgetKeptFiles,
  STORAGE,
  PASTE_LIMIT,
  ensureLocale,
  installLocale,
  createLocale,
  mentionSpans,
  pluginMentionItems,
  tokenizeUserText,
  contextPresentation,
  SubagentComposer,
  RuntimeOptionsSettings,
  PluginUpdates,
  checkPluginVersions,
} = mod.exports

const resolveType = type => (type && typeof type === 'object' && type.$$typeof === MEMO_TYPE ? type.type : type)

const expand = (node, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${child?.props?.key ?? idx}]`))
  if (!node || typeof node !== 'object') return node
  const fn = resolveType(node.type)
  if (typeof fn === 'function') {
    const id = `${path}/${fn.name || 'fn'}:${node.props?.key ?? ''}`
    let bucket = current.fibers.get(id)
    if (!bucket) { bucket = { slots: [], index: 0 }; current.fibers.set(id, bucket) }
    bucket.index = 0
    const prev = current.fiber
    current.fiber = bucket
    try {
      if (fn.prototype instanceof TestComponent) {
        const cell = slot(() => ({ inst: new fn(node.props) }))
        cell.inst.props = node.props
        return expand(cell.inst.render(), id)
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  const ref = node.props?.ref
  if (ref && typeof ref === 'object' && ref.current === null) ref.current = field
  return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}.c`) } }
}

const mount = (Component, props) => {
  const inst = {
    fibers: new Map(), effects: [], props,
    render(next = inst.props) {
      inst.props = next
      current = inst
      const out = expand(react.createElement(Component, next))
      current = undefined
      for (const run of inst.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const bucket of inst.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
  return inst
}

const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
const plain = v => JSON.parse(JSON.stringify(v))
const tick = () => new Promise(resolve => setImmediate(resolve))

test('activeComposerTrigger and applyTriggerText parse @ mentions and leading / commands cleanly', () => {
  assert.deepEqual(plain(activeComposerTrigger('@wr', 3)), { kind: 'mention', start: 0, end: 3, query: 'wr' })
  assert.deepEqual(plain(activeComposerTrigger('hi @De', 6)), { kind: 'mention', start: 3, end: 6, query: 'De' })
  assert.equal(activeComposerTrigger('a@b.com', 7), null, 'email address must not trigger @ menu')
  assert.equal(activeComposerTrigger('@writer next', 12), null, 'space closes @ query')

  assert.deepEqual(plain(activeComposerTrigger('/sch', 4)), { kind: 'command', start: 0, end: 4, query: 'sch' })
  assert.equal(activeComposerTrigger('say /sch', 8), null, '/ only triggers at index 0')
  assert.equal(activeComposerTrigger('/sch extra', 10), null, 'space closes / command')

  const spliced = applyTriggerText('hi @wr please', { start: 3, end: 6 }, '@Writer ')
  assert.deepEqual(plain(spliced), { text: 'hi @Writer please', caret: 11 })

  // Mid-token caret replaces the whole mention without leaving trailing characters or double spaces.
  const midTrigger = activeComposerTrigger('Ask @Wr|iter for help'.replace('|', ''), 7)
  assert.deepEqual(plain(midTrigger), { kind: 'mention', start: 4, end: 11, query: 'Wr' })
  assert.deepEqual(plain(applyTriggerText('Ask @Writer for help', midTrigger, '@Writer ')), { text: 'Ask @Writer for help', caret: 12 })

  const midCmd = activeComposerTrigger('/shor', 3)
  assert.deepEqual(plain(midCmd), { kind: 'command', start: 0, end: 5, query: 'sh' })

  const midZhCmd = activeComposerTrigger('/换段', 2)
  assert.deepEqual(plain(midZhCmd), { kind: 'command', start: 0, end: 3, query: '换' })

  // Caret immediately before punctuation preserves the punctuation and following words.
  const beforeComma = activeComposerTrigger('Ask @Wr, please', 7)
  assert.deepEqual(plain(beforeComma), { kind: 'mention', start: 4, end: 7, query: 'Wr' })
  assert.equal(applyTriggerText('Ask @Wr, please', beforeComma, '@Writer ').text, 'Ask @Writer , please')
})

test('buildComposerMenuItems populates @ mentions, + -> Reference a chat, and / slash commands', async () => {
  const ran = []
  const roster = {
    ready: true,
    bots: [
      { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' },
      { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2' },
    ],
    byId: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2' },
    },
    rooms: [{ id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' }],
    roomsById: { r1: { id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' } },
  }
  const actions = {
    openSettings: (page, id) => ran.push(['settings', page, id]),
    composeGoal: id => ran.push(['goal', id]),
    showDetails: id => ran.push(['details', id]),
    openShortcuts: () => ran.push(['shortcuts']),
    newPart: async (botId, sid, options) => { ran.push(['newPart', botId, sid, options]); return { sessionId: 'b1-next' } },
  }

  // DM mentions exclude self.
  const dmMentions = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(dmMentions.map(i => i.title)), ['Writer'])
  assert.equal(dmMentions[0].insertText, '@Writer ')

  // Group mentions include members + Everyone, and localized non-English locales (e.g. French)
  // emit canonical "@everyone " so `mentionSpans` routes to every member while Chinese keeps "@所有人 ".
  const roomMentions = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
  assert.deepEqual(plain(roomMentions.map(i => i.title)), ['Chief', 'Writer', 'Everyone'])
  await ensureLocale('fr')
  const stopFr = installLocale(createLocale('fr'))
  try {
    const frRoom = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
    const everyoneRow = frRoom.find(item => item.key === 'room:everyone')
    assert.equal(everyoneRow.insertText, '@everyone ')
    assert.equal(mentionSpans(everyoneRow.insertText, roster.bots).some(span => span.all === true), true)
  } finally {
    stopFr()
  }
  await ensureLocale('zh')
  const stopZh = installLocale(createLocale('zh'))
  try {
    const zhRoom = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
    const everyoneRow = zhRoom.find(item => item.key === 'room:everyone')
    assert.equal(everyoneRow.insertText, '@所有人 ')
    assert.equal(mentionSpans(everyoneRow.insertText, roster.bots).some(span => span.all === true), true)
  } finally {
    stopZh()
  }
  installLocale(createLocale('en'))

  // Reference a chat formats canonical dsh-session mention.
  const refs = buildComposerMenuItems({ mode: 'reference', query: '', roster, sessions: { ids: ['ext-1'], byId: { 'ext-1': { id: 'ext-1', title: 'External Chat', updatedAt: 1000 } } }, sessionId: 'b1', actions })
  assert.equal(refs.length, 2)
  assert.match(refs[0].insertText, /^@\[Chat with Writer\]\(dsh-session:/)
  assert.match(refs[1].insertText, /^@\[External Chat\]\(dsh-session:/)

  // Slash commands include /new-part in DM current part and exclude /new-part in group;
  // /goal is included in group (with admin) and excluded in DM, and every command carries a 1-line subtitle.
  const dmCmds = buildComposerMenuItems({ mode: 'command', query: '', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(dmCmds.map(c => c.code)), ['/scheduled-task', '/new-part', '/details', '/shortcuts'])
  assert.equal(dmCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  const byEnglish = buildComposerMenuItems({ mode: 'command', query: 'new-p', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byEnglish.map(c => c.code)), ['/new-part'])
  const byChineseAlias = buildComposerMenuItems({ mode: 'command', query: '换段', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byChineseAlias.map(c => c.code)), ['/new-part'])
  const byChinesePhrase = buildComposerMenuItems({ mode: 'command', query: '新的一段', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byChinesePhrase.map(c => c.code)), ['/new-part'])
  await dmCmds.find(c => c.code === '/new-part').run()

  const roomCmds = buildComposerMenuItems({ mode: 'command', query: '', roster, sessionId: 'r1', actions })
  assert.deepEqual(plain(roomCmds.map(c => c.code)), ['/scheduled-task', '/goal', '/details', '/shortcuts'])
  assert.equal(roomCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  const agentRoster = { ...roster, agentOf: { 'a-s1': 'a1' } }
  const agentCmds = buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster: agentRoster,
    sessionId: 'a-s1',
    actions: { ...actions, openFiles: () => {}, canOpenTerminal: () => true, newTerminal: () => {} },
  })
  assert.deepEqual(plain(agentCmds.map(c => c.code)), ['/files', '/terminal', '/shortcuts'])
  assert.equal(agentCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  const capable = { mode: 'command', roster: agentRoster, actions, agentCommands: ['goal', 'plan'] }
  const native = buildComposerMenuItems({ ...capable, sessionId: 'a-s1' }).filter(c => c.kind === 'insert')
  assert.deepEqual(plain(native.map(c => c.insertText)), ['/goal ', '/plan '])
  assert.equal(buildComposerMenuItems({ ...capable, sessionId: 'b1' }).some(c => c.kind === 'insert'), false)
  assert.equal(buildComposerMenuItems({ ...capable, sessionId: 'r1' }).find(c => c.code === '/goal').kind, 'command')
  roomCmds.find(c => c.code === '/goal').run()
  roomCmds.find(c => c.code === '/scheduled-task').run()
  roomCmds.find(c => c.code === '/shortcuts').run()
  assert.deepEqual(plain(ran), [
    ['newPart', 'b1', 'b1', { manual: true, clean: true }],
    ['goal', 'r1'],
    ['settings', 'schedules', 'room:r1'],
    ['shortcuts'],
  ])
})

test('ordinary agent transcripts replay native command output and follow the committed plan projection', () => {
  const log = {
    ...emptyLog(), projections: { asOfSeq: 2, values: { plan: { active: true } } },
    events: [
      { seq: 1, type: 'command/run', data: { commandId: 'p', name: 'plan' } },
      { seq: 2, type: 'command/done', data: { commandId: 'p', kind: 'success', text: 'Plan mode on.' } },
    ],
  }
  assert.equal(planModeActive(log), true)
  assert.equal(planModeActive({ ...log, events: [...log.events, { seq: 3, type: 'plan/mode', data: { active: false } }] }), false)
  assert.equal(buildSessionRows(log).some(row => row.kind === 'native-command'), false)
  assert.deepEqual(plain(buildSessionRows(log, { agentCommands: true }).map(row => [row.kind, row.name, row.text])), [
    ['native-command', 'plan', 'Plan mode on.'],
  ])
})

test('the desktop plan dock distinguishes dismissal, revision feedback, and approval', async () => {
  const sent = []
  const controls = {
    commands: ['plan'], goal: null, review: { id: 'review', detail: '# Mock plan' },
    answerReview: async (...args) => sent.push(args),
  }
  const dock = mount(NativeAgentDock, { controls, log: emptyLog() })
  const button = (tree, label) => all(tree, node => node.type === 'button' && textOf(node) === label)[0]
  try {
    let tree = dock.render()
    assert.match(textOf(tree), /# Mock plan/)
    all(tree, node => node.type === 'textarea')[0].props.onChange({ target: { value: 'Add a regression test' } })
    tree = dock.render()
    assert.equal(button(tree, 'Approve').props.disabled, true)
    button(tree, 'Keep planning').props.onClick()
    await tick()
    tree = dock.render()
    button(tree, 'Dismiss').props.onClick()
    await tick()
    tree = dock.render()
    all(tree, node => node.type === 'textarea')[0].props.onChange({ target: { value: '' } })
    button(dock.render(), 'Approve').props.onClick()
    await tick()
    assert.deepEqual(sent, [['review', 'revise', 'Add a regression test'], ['review', 'dismiss', undefined], ['review', 'approve', undefined]])
  } finally { dock.unmount() }
})

test('the MoMo agent composer dispatches native commands without sending an optimistic chat message', async () => {
  const sessionId = 'native-ui-agent'
  const calls = []
  const send = []
  const ui = new Set()
  const roster = { ready: true, speech: false, bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {},
    agentOf: { [sessionId]: 'owner' }, agentsById: { owner: { name: 'MoMo agent' } } }
  const team = {
    actions: { speech: () => undefined, sessionCommands: async () => ({ commands: [{ name: 'goal', input: 'objective' }] }), runSessionCommand: async (id, line) => { calls.push(['session-command-run', { sessionId: id, line }]); return { matched: true, result: { kind: 'success' } } }, noteSent() {}, noteLive() {}, clearQuote() {}, send: async (...args) => send.push(args) },
    hooks: { useRoster: select => select(roster), useUi: select => select({}),
      useSessions: select => select({ ids: [], byId: {} }), useSessionStatus: select => select(new Map()) },
    chat: { on: fn => { ui.add(fn); return () => ui.delete(fn) } },
  }
  const savedCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'agent-controls-state') return { commands: ['goal', 'plan'], goal: null, review: null }
    if (endpoint === 'agent-controls-command') calls.push([endpoint, payload])
    return true
  }
  const chat = mount(Chat, { sessionId, team })
  const input = tree => all(tree, node => node.props?.['data-bt-composer-input'] !== undefined)[0]
  try {
    chat.render()
    await tick()
    let tree = chat.render()
    input(tree).props.onChange({ target: { value: '/go', selectionStart: 3 } })
    tree = chat.render()
    await tick()
    tree = chat.render()
    all(tree, node => node.props?.className === 'dsb-cmenu-row')[0].props.onClick()
    assert.equal(input(chat.render()).props.value, '/goal ')
    input(chat.render()).props.onChange({ target: { value: '/goal Walk through the fixtures', selectionStart: 31 } })
    all(chat.render(), node => node.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    tree = chat.render()
    assert.deepEqual(plain(calls), [['session-command-run', { sessionId, line: '/goal Walk through the fixtures' }]])
    assert.deepEqual(send, [])
    assert.equal(all(tree, node => node.props?.className === 'dsb-pending').length, 0)
    input(tree).props.onChange({ target: { value: '/planner is a tool name', selectionStart: 23 } })
    all(chat.render(), node => node.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    assert.deepEqual(send, [[sessionId, '/planner is a tool name']])
  } finally {
    chat.unmount()
    sandbox.__testCall = savedCall
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('ApprovalDock shows only foreground DM approvals and dispatches allow/reject with error handling', async () => {
  const decisions = []
  let failOnce = false
  const work = {
    approvals: [
      { id: 'a-fg', botId: 'b1', sessionId: 'b1', tool: 'bash', reason: 'Run deploy', detail: { code: 'npm run deploy' }, answerable: true },
      { id: 'a-task', botId: 'b1', sessionId: 't1', taskId: 'task-1', tool: 'bash', reason: 'Bg task', answerable: true },
      { id: 'a-room', botId: 'b1', roomId: 'r1', sessionId: 'g1', tool: 'bash', reason: 'Group', answerable: true },
      { id: 'a-other', botId: 'b2', sessionId: 'b2', tool: 'bash', reason: 'Other bot', answerable: true },
      { id: 'a-ro', botId: 'b1', sessionId: 'b1', tool: 'bash', reason: 'Unanswerable', answerable: false },
    ],
  }
  assert.deepEqual(plain(foregroundApprovalsOf(work.approvals, 'b1').map(e => e.id)), ['a-fg'])

  const actions = {
    answerApproval: async (id, choice) => {
      if (failOnce) { failOnce = false; throw new Error('Stale approval') }
      decisions.push([id, choice])
    },
  }
  const inst = mount(ApprovalDock, { botId: 'b1', useWork: s => s(work), actions, readOnly: false })
  try {
    let tree = inst.render()
    assert.match(textOf(tree), /Waiting for approval/)
    assert.match(textOf(tree), /npm run deploy/)
    assert.match(textOf(tree), /Run deploy/)

    // Failed answer surfaces inline alert and unlocks buttons.
    failOnce = true
    const btns = all(tree, n => n.type === 'button')
    assert.equal(btns[0].props.className, 'bt-q-btn')
    assert.equal(btns[1].props.className, 'bt-q-submit')
    btns[1].props.onClick() // Allow once
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /Stale approval/)
    assert.equal(all(tree, n => n.type === 'button')[1].props.disabled, false)

    // Synchronous double-click fires answerApproval exactly once.
    const liveBtns = all(tree, n => n.type === 'button')
    liveBtns[0].props.onClick()
    liveBtns[1].props.onClick()
    await tick()
    assert.deepEqual(decisions, [['a-fg', 'reject']])

    // Read-only disables buttons.
    const roTree = inst.render({ botId: 'b1', useWork: s => s(work), actions, readOnly: true })
    assert.equal(all(roTree, n => n.type === 'button').every(b => b.props.disabled === true), true)
  } finally {
    inst.unmount()
  }
})

test('matchGlobalShortcut and ShortcutsDialog respect platform, IME, settings Cmd+K, and Escape', () => {
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK' }, { mac: true, settingsOpen: false }), 'palette')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK' }, { mac: true, settingsOpen: true }), null)
  assert.equal(matchGlobalShortcut({ metaKey: true, key: ',', code: 'Comma' }, { mac: true }), 'settings')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'n', code: 'KeyN' }, { mac: true }), 'new-chat')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '\\', code: 'Backslash' }, { mac: true }), 'sidebar')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '/', code: 'Slash' }, { mac: true }), 'shortcuts')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: 'k', code: 'KeyK' }, { mac: false }), 'palette')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK', nativeEvent: { isComposing: true } }, { mac: true }), null)

  let closed = 0
  portalTargets.length = 0
  let focusedPrev = 0
  const prevEl = { isConnected: true, focus() { focusedPrev += 1 } }
  const modalInput = { isConnected: true, focus() {} }
  sandbox.document.activeElement = prevEl
  const inst = mount(ShortcutsDialog, { open: true, enterToSend: false, onClose: () => { closed += 1 } })
  try {
    const tree = inst.render()
    assert.equal(portalTargets.includes(sandbox.document.body), true)
    assert.match(textOf(tree), /Keyboard shortcuts/)
    assert.match(textOf(tree), /Toggle sidebar/)
    // enterToSend: false displays Cmd+Enter for Send message.
    const sendRow = all(tree, n => n.props?.className === 'dsb-shortcuts-row' && /Send message/.test(textOf(n)))[0]
    assert.match(textOf(sendRow), /⌘.*Enter/)
    // Escape key dismisses the modal via shared overlay-hooks stack.
    for (const fn of winListeners.get('keydown') ?? []) {
      fn({ key: 'Escape', defaultPrevented: false, preventDefault() {}, stopPropagation() {} })
    }
    assert.equal(closed, 1)
    const closeBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-shortcuts-close'))[0]
    closeBtn.props.onClick()
    assert.equal(closed, 2)

    // Closing while another modal already took focus must NOT steal focus back to prevEl.
    sandbox.document.activeElement = modalInput
    inst.render({ open: false, enterToSend: false, onClose: () => { closed += 1 } })
    assert.equal(focusedPrev, 0, 'closing shortcuts must not steal focus from a newly opened modal')

    // Closing back to document.body restores focus to prevEl.
    sandbox.document.activeElement = prevEl
    inst.render({ open: true, enterToSend: false, onClose: () => { closed += 1 } })
    sandbox.document.activeElement = sandbox.document.body
    inst.render({ open: false, enterToSend: false, onClose: () => { closed += 1 } })
    assert.equal(focusedPrev, 1, 'closing shortcuts back to body restores previous focus')
  } finally {
    sandbox.document.activeElement = null
    inst.unmount()
  }
})

test('the workspace dialog stages native folder selections and cancellation without adding a workspace', async () => {
  const added = []
  const saved = []
  let picked = 0
  let resolvePick
  const actions = {
    folders: async () => ({ picker: 'native', folders: [] }),
    folderPick: () => { picked += 1; return new Promise(resolve => { resolvePick = resolve }) },
    addAgentWorkspace: async path => { added.push(path); return { id: 'new-workspace' } },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose() {}, onAdded: result => saved.push(result) })
  const input = tree => all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
  const picker = tree => all(tree, node => node.type === 'button' && node.props['aria-label'] === 'Choose a folder…')[0]
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    input(tree).props.onChange({ target: { value: '/typed/path' } })
    tree = inst.render()
    picker(tree).props.onClick()
    picker(tree).props.onClick()
    assert.equal(picked, 1, 'opening the native picker twice before a render must open it once')
    assert.equal(picker(inst.render()).props.disabled, true)
    resolvePick('/picked/project')
    await tick()
    tree = inst.render()
    assert.equal(input(tree).props.value, '/picked/project')
    assert.deepEqual(added, [], 'choosing a folder fills the field and waits for explicit submission')
    assert.deepEqual(saved, [])

    picker(tree).props.onClick()
    resolvePick(null)
    await tick()
    tree = inst.render()
    assert.equal(input(tree).props.value, '/picked/project', 'cancelling preserves the current draft')
    assert.equal(picker(tree).props.disabled, false)
    assert.deepEqual(added, [])
  } finally { inst.unmount() }
})

test('the workspace dialog stages a known folder until the user submits it', async () => {
  const added = []
  const saved = []
  const actions = {
    folders: async () => ({ picker: null, folders: [{ title: 'MoMo project', path: '/known/momo' }] }),
    addAgentWorkspace: async path => { added.push(path); return { id: 'known-workspace' } },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose() {}, onAdded: result => saved.push(result) })
  try {
    inst.render()
    await tick()
    const folder = all(inst.render(), node => node.type === 'button' && node.props.title === '/known/momo')[0]
    assert.match(textOf(folder), /MoMo project/)
    folder.props.onClick()
    const tree = inst.render()
    assert.equal(all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0].props.value, '/known/momo')
    assert.deepEqual(added, [])
    assert.deepEqual(saved, [])
    all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
    assert.deepEqual(added, ['/known/momo'])
    assert.deepEqual(saved, [{ id: 'known-workspace' }])
  } finally { inst.unmount() }
})

test('the workspace dialog stages folder additions and primary folder changes for an existing project', async () => {
  const updates = []
  const saved = []
  const workspace = { id: 'project', directories: ['/project/old', '/project/next'] }
  const actions = {
    folders: async () => ({ picker: null, folders: [] }),
    updateAgentWorkspace: async (id, directories, expected) => {
      updates.push([id, Array.from(directories), expected])
      return { id: workspace.id }
    },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, workspace, onClose() {}, onAdded: result => saved.push(result) })
  const buttons = (tree, label) => all(tree, node => node.type === 'button' && node.props['aria-label'] === label)
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    buttons(tree, 'Move folder up')[1].props.onClick()
    tree = inst.render()
    const input = all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
    input.props.onChange({ target: { value: '/project/added' } })
    assert.deepEqual(updates, [])
    const surface = all(inst.render(), node => node.props?.onSubmit)[0]
    await surface.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(updates, [['project', ['/project/next', '/project/old', '/project/added'], workspace.directories]])
    assert.deepEqual(saved, [{ id: 'project' }])
  } finally { inst.unmount() }
})

test('only a crash or disposal offers explicit continuation of an interrupted Agent turn', () => {
  const retry = (reason, isAgent = true, following = []) => sandbox.module.exports.latestRetryableFailure([
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'turn/end', data: { turn: 3, reason } },
    ...following,
  ], { isAgent })
  assert.equal(retry({ kind: 'interrupted' }).interrupted, true)
  assert.equal(retry({ kind: 'aborted', reason: { kind: 'disposed' } }).paused, true)
  assert.equal(retry({ kind: 'aborted', reason: { kind: 'user' } }), null)
  assert.equal(retry({ kind: 'interrupted' }, false), null)
  assert.equal(retry({ kind: 'interrupted' }, true, [{ type: 'turn/start', data: { turn: 4 } }]), null)
})

test('a native folder picker finishing after the workspace dialog unmounts cannot add a workspace', async () => {
  const added = []
  const saved = []
  let resolvePick
  const actions = {
    folders: async () => ({ picker: 'native', folders: [] }),
    folderPick: () => new Promise(resolve => { resolvePick = resolve }),
    addAgentWorkspace: async path => added.push(path),
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose() {}, onAdded: result => saved.push(result) })
  inst.render()
  await tick()
  all(inst.render(), node => node.type === 'button' && node.props['aria-label'] === 'Choose a folder…')[0].props.onClick()
  inst.unmount()
  resolvePick('/late/project')
  await tick()
  assert.deepEqual(added, [])
  assert.deepEqual(saved, [])
})

test('the workspace dialog trims explicit submissions and guards pending additions before a render', async () => {
  const added = []
  const saved = []
  let closed = 0
  let resolveAdd
  const result = { id: 'new-workspace', path: '/projects/momo' }
  const actions = {
    folders: async () => ({ picker: null, folders: [] }),
    addAgentWorkspace: path => { added.push(path); return new Promise(resolve => { resolveAdd = resolve }) },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose: () => { closed += 1 }, onAdded: value => saved.push(value) })
  try {
    let tree = inst.render()
    let prevented = 0
    const submit = () => ({ preventDefault() { prevented += 1 } })
    all(tree, node => node.type === 'form')[0].props.onSubmit(submit())
    assert.deepEqual(added, [], 'an empty path cannot create a workspace')
    all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0].props.onChange({ target: { value: '  /projects/momo \t' } })
    tree = inst.render()
    const form = all(tree, node => node.type === 'form')[0]
    form.props.onSubmit(submit())
    form.props.onSubmit(submit())
    assert.deepEqual(added, ['/projects/momo'])
    assert.equal(prevented, 3)
    assert.deepEqual(saved, [], 'onAdded waits for the server to finish')
    const pending = inst.render()
    assert.equal(all(pending, node => node.type === 'button' && node.props.type === 'submit')[0].props.disabled, true)
    resolveAdd(result)
    await tick()
    assert.deepEqual(saved, [result])
    assert.equal(closed, 0, 'the parent handles closing after receiving the added workspace')
  } finally { inst.unmount() }
})

test('the workspace dialog keeps a failed path editable and retries after an inline error', async () => {
  const attempted = []
  const saved = []
  let closed = 0
  const result = { id: 'retried-workspace' }
  const actions = {
    folders: async () => ({ picker: null, folders: [] }),
    addAgentWorkspace: async path => {
      attempted.push(path)
      if (attempted.length === 1) throw new Error('The folder does not exist')
      return result
    },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose: () => { closed += 1 }, onAdded: value => saved.push(value) })
  const input = tree => all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
  try {
    let tree = inst.render()
    input(tree).props.onChange({ target: { value: ' /missing/project ' } })
    all(inst.render(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
    tree = inst.render()
    assert.match(textOf(all(tree, node => node.props.role === 'alert')), /The folder does not exist/)
    assert.equal(input(tree).props.value, ' /missing/project ')
    assert.equal(input(tree).props.disabled, false)
    assert.equal(closed, 0)
    assert.deepEqual(saved, [])
    input(tree).props.onChange({ target: { value: '/existing/project' } })
    all(inst.render(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
    assert.deepEqual(attempted, ['/missing/project', '/existing/project'])
    assert.deepEqual(saved, [result])
  } finally { inst.unmount() }
})

test('the workspace dialog blocks IME confirmation and read-only submissions and folder picking', async () => {
  const calls = []
  const actions = {
    folders: async () => ({ picker: 'native', folders: [] }),
    folderPick: async () => { calls.push('pick'); return '/picked' },
    addAgentWorkspace: async path => { calls.push(['add', path]); return { id: 'unexpected' } },
  }
  const props = { actions, onClose() {}, onAdded() {} }
  const inst = mount(AgentWorkspaceDialog, props)
  const input = tree => all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    input(tree).props.onChange({ target: { value: '/projects/momo' } })
    tree = inst.render()
    let prevented = 0
    for (const nativeEvent of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
      all(tree, node => node.type === 'form')[0].props.onKeyDown({ key: 'Enter', nativeEvent, preventDefault() { prevented += 1 } })
    }
    assert.equal(prevented, 2, 'IME confirmation must prevent the form default submission')
    assert.deepEqual(calls, [])

    tree = inst.render({ ...props, readOnly: true })
    const picker = all(tree, node => node.type === 'button' && node.props['aria-label'] === 'Choose a folder…')[0]
    assert.equal(input(tree).props.disabled, true)
    assert.equal(picker.props.disabled, true)
    assert.equal(all(tree, node => node.type === 'button' && node.props.type === 'submit')[0].props.disabled, true)
    picker.props.onClick()
    all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
    assert.deepEqual(calls, [], 'handlers also enforce read-only while a path is already staged')
  } finally { inst.unmount() }
})

test('the workspace dialog browses folders inline and stages the chosen path before adding', async () => {
  const listed = []
  const added = []
  let resolveList
  const actions = {
    folders: async () => ({ picker: 'browse', folders: [] }),
    folderList: path => { listed.push(path); return new Promise(resolve => { resolveList = resolve }) },
    addAgentWorkspace: async path => { added.push(path); return { id: 'browsed-workspace' } },
  }
  const inst = mount(AgentWorkspaceDialog, { actions, onClose() {}, onAdded() {} })
  const button = (tree, label) => all(tree, node => node.type === 'button' && textOf(node).trim() === label)[0]
  const input = tree => all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    input(tree).props.onChange({ target: { value: '/projects' } })
    tree = inst.render()
    const browse = button(tree, 'Browse folders…')
    browse.props.onClick()
    browse.props.onClick()
    assert.deepEqual(listed, ['/projects'], 'a pending listing ignores a second browse request before render')
    resolveList({ path: '/projects', crumbs: [{ path: '/', name: '/' }, { path: '/projects', name: 'projects' }], entries: [{ path: '/projects/momo', name: 'momo', hidden: false }] })
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /momo/)
    button(tree, 'momo').props.onClick()
    assert.deepEqual(listed, ['/projects', '/projects/momo'])
    resolveList({ path: '/projects/momo', crumbs: [{ path: '/', name: '/' }, { path: '/projects', name: 'projects' }, { path: '/projects/momo', name: 'momo' }], entries: [] })
    await tick()
    tree = inst.render()
    button(tree, 'Use this folder').props.onClick()
    tree = inst.render()
    assert.equal(input(tree).props.value, '/projects/momo')
    assert.deepEqual(added, [], 'browsing only stages the folder until the user submits the dialog')
    all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
    assert.deepEqual(added, ['/projects/momo'])
  } finally { inst.unmount() }
})

test('the workspace dialog portals to the body and supports Escape and Cancel without adding', async () => {
  const added = []
  let closed = 0
  const actions = {
    folders: async () => ({ picker: null, folders: [] }),
    addAgentWorkspace: async path => added.push(path),
  }
  const oldActive = sandbox.document.activeElement
  const inst = mount(AgentWorkspaceDialog, { actions, onClose: () => { closed += 1 }, onAdded() {} })
  portalTargets.length = 0
  field.focused = false
  try {
    const tree = inst.render()
    assert.equal(portalTargets.includes(sandbox.document.body), true)
    assert.equal(all(tree, node => node.props.role === 'dialog' && node.props['aria-modal'] === true).length, 1)
    const input = all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Folder path')[0]
    assert.equal(field.focused || input.props.autoFocus === true, true, 'the folder field receives initial focus')
    for (const fn of winListeners.get('keydown') ?? []) fn({ key: 'Escape', defaultPrevented: false })
    assert.equal(closed, 1)
    all(tree, node => node.type === 'button' && textOf(node).trim() === 'Cancel')[0].props.onClick()
    assert.equal(closed, 2)
    assert.deepEqual(added, [])
  } finally {
    inst.unmount()
    sandbox.document.activeElement = oldActive
  }
})

test('the workspace dialog restores escaped focus after picking while respecting pending and desktop cards', async () => {
  const listeners = new Set()
  const document = sandbox.document
  const original = {
    addEventListener: document.addEventListener, removeEventListener: document.removeEventListener,
    querySelector: document.querySelector, activeElement: document.activeElement,
  }
  let cardOpen = false
  let resolvePick
  let unmounted = false
  document.addEventListener = (type, fn) => { if (type === 'focusin') listeners.add(fn) }
  document.removeEventListener = (type, fn) => { if (type === 'focusin') listeners.delete(fn) }
  document.querySelector = selector => cardOpen && selector === '.dsb-card-layer:not([data-leaving])' ? {} : null
  document.activeElement = { outside: true }
  const inst = mount(AgentWorkspaceDialog, {
    actions: {
      folders: async () => ({ picker: 'native', folders: [] }),
      folderPick: () => new Promise(resolve => { resolvePick = resolve }),
    }, onClose() {}, onAdded() {},
  })
  const focusOutside = () => {
    field.focused = false
    for (const fn of listeners) fn({ target: document.activeElement })
    return field.focused
  }
  try {
    inst.render()
    await tick()
    const tree = inst.render()
    assert.equal(listeners.size, 1)
    all(tree, node => node.type === 'button' && node.props['aria-label'] === 'Choose a folder…')[0].props.onClick()
    assert.equal(focusOutside(), false, 'the pending native picker can take focus')
    resolvePick('/picked/project')
    await tick()
    inst.render()
    assert.equal(focusOutside(), true, 'focus escaping after the picker closes returns to the folder field')
    cardOpen = true
    assert.equal(focusOutside(), false, 'an active desktop card can keep focus')
    cardOpen = false
    assert.equal(focusOutside(), true, 'the dialog keeps focus again after the desktop card closes')
    inst.unmount()
    unmounted = true
    assert.equal(listeners.size, 0, 'unmount removes the focus keeper')
  } finally {
    if (!unmounted) inst.unmount()
    Object.assign(document, original)
  }
})

test('desktop folder actions prefer the native bridge and preserve known API folders', async () => {
  const calls = []
  let picked = 0
  const originalCall = sandbox.__testCall
  const originalApp = sandbox.dsBotApp
  const info = { team: '/team', picker: 'browse', folders: [{ title: 'Known project', path: '/known/project' }] }
  sandbox.__testCall = async endpoint => { calls.push(endpoint); return info }
  sandbox.dsBotApp = { pickWorkspaceFolder: async () => { picked += 1; return '/native/project' } }
  try {
    const { actions } = createTeam()
    assert.deepEqual(plain(await actions.folders()), { ...info, picker: 'native' })
    assert.equal(info.picker, 'browse', 'advertising the native picker must preserve the API response')
    assert.equal(await actions.folderPick(), '/native/project')
    assert.equal(picked, 1)
    assert.deepEqual(calls, ['folders'], 'the native bridge replaces the API folder-pick request')
  } finally {
    sandbox.__testCall = originalCall
    sandbox.dsBotApp = originalApp
  }
})

test('cancelling the native workspace picker does not fall back to the API picker', async () => {
  const calls = []
  let selected
  let picked = 0
  const originalCall = sandbox.__testCall
  const originalApp = sandbox.dsBotApp
  sandbox.__testCall = async endpoint => { calls.push(endpoint); return '/unexpected/fallback' }
  sandbox.dsBotApp = { pickWorkspaceFolder: async () => { picked += 1; return selected } }
  try {
    const { actions } = createTeam()
    for (selected of [undefined, null]) assert.equal(await actions.folderPick(), selected)
    assert.equal(picked, 2)
    assert.deepEqual(calls, [], 'undefined and null are cancellation results, not missing bridge capability')
  } finally {
    sandbox.__testCall = originalCall
    sandbox.dsBotApp = originalApp
  }
})

test('folder actions use the existing API when the desktop picker bridge is absent', async () => {
  const calls = []
  const originalCall = sandbox.__testCall
  const originalApp = sandbox.dsBotApp
  const info = { team: '/team', picker: 'browse', folders: [{ title: 'API project', path: '/api/project' }] }
  sandbox.__testCall = async endpoint => { calls.push(endpoint); return endpoint === 'folders' ? info : '/api/selected' }
  try {
    for (const app of [undefined, {}]) {
      sandbox.dsBotApp = app
      const { actions } = createTeam()
      assert.deepEqual(plain(await actions.folders()), info)
      assert.equal(await actions.folderPick(), '/api/selected')
    }
    assert.deepEqual(calls, ['folders', 'folder-pick', 'folders', 'folder-pick'])
  } finally {
    sandbox.__testCall = originalCall
    sandbox.dsBotApp = originalApp
  }
})

test('extractTurnFacts, turn-tail BtwTurnTail/LearningTurnTail, deliverables SaveFileAction, and createTeam turnFacts/watchTurns wire end-to-end', async () => {
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'state') return { unchanged: true }
    return {}
  }
  const team = createTeam()
  let notified = 0
  const unwatch = team.actions.watchTurns('b1', () => { notified += 1 })
  try {
    // Verify actions.learningAnswer and shortcuts overlay cleanup on createTeam.
    await team.actions.learningAnswer('lp-pending', true)
    assert.deepEqual(plain(calls[0]), ['learning-answer', { id: 'lp-pending', approve: true }])
    team.actions.openShortcuts()
    team.actions.openSettings('general')
    const uiProbe = mount(() => {
      const shortcuts = team.hooks.useUi(s => s.shortcuts)
      return { type: 'probe', props: { shortcuts } }
    }, {})
    assert.equal(uiProbe.render().props.shortcuts, false, 'opening Settings clears shortcuts modal')
    uiProbe.unmount()

    const log = applyFrame(emptyLog(), {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 6,
      hasMore: false,
      records: [
        { type: 'event', event: { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } } },
        { type: 'event', event: { seq: 2, time: 1010, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Here is your report.' }] } } } },
        // First item is invalid (empty path); second item MUST retain original index=1 for present://file!
        { type: 'event', event: { seq: 3, time: 1015, type: 'deliverables/presented', data: { turn: 1, files: [{ path: '' }, { path: '/repo/out/summary.pdf', description: 'Q4 summary' }] } } },
        { type: 'event', event: { seq: 4, time: 1020, type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } } },
        { type: 'event', event: { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } } },
      ],
    }).log

    const facts = extractTurnFacts(log.events, { roster: { exchangeTurns: { b1: [99] } }, sessionId: 'b1' })
    assert.equal(facts.openTurn, 2)
    assert.deepEqual(plain(facts.turns.get(1)), { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 4, time: 1020 } })
    assert.deepEqual(plain(facts.turns.get(2)), { turn: 2, status: 'open', start: { seq: 5, time: 2000 } })
    assert.deepEqual(plain(facts.userMessages), [])

    const withUserFacts = extractTurnFacts([
      { seq: 0, time: 990, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Generate Q4 report' }] } },
      ...log.events,
    ], { roster: { exchangeTurns: { b1: [99] } }, sessionId: 'b1' })
    assert.deepEqual(plain(withUserFacts.userMessages), [{ seq: 0, text: 'Generate Q4 report', time: 990 }])

    // Hidden internal exchange turns are excluded so learning proposals never strand on a hidden turn.
    const hiddenFacts = extractTurnFacts([
      ...log.events,
      { seq: 6, time: 1500, type: 'turn/start', data: { turn: 3 } },
      { seq: 7, time: 1520, type: 'turn/end', data: { turn: 3, reason: { kind: 'stop' } } },
    ], { roster: { exchangeTurns: { b1: [3] } }, sessionId: 'b1' })
    assert.equal(hiddenFacts.turns.has(3), false, 'hidden exchange turn must be excluded from turnFacts')

    const rows = buildSessionRows(log, { roster: { exchangeTurns: {} }, sessionId: 'b1' })
    assert.deepEqual(plain(rows.map(r => r.kind)), ['assistant', 'deliverables', 'turn-tail'])
    assert.equal(rows[1].files[0].index, 1, 'filtered deliverable preserves original array index')

    const roster = {
      ready: true,
      bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: [] }],
      byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', parts: [] } },
      rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {},
      btwCards: {
        b1: [
          { id: 'btw-1', partId: 'b1', question: 'Quick check?', answer: 'All good.', status: 'done', anchorSeq: 2 },
          { id: 'btw-2', partId: 'b1', question: 'Open turn aside?', answer: 'Still running.', status: 'done', anchorSeq: 5 },
        ],
      },
      learning: {
        b1: [
          { id: 'lp-pending', botId: 'b1', kind: 'skill', action: 'create', name: 'terse-replies', content: '# Terse\nKeep replies crisp.', why: 'Remember terse replies', at: 1030 },
        ],
      },
      learningSettled: {
        b1: [
          { id: 'lp-settled', botId: 'b1', kind: 'skill', action: 'create', name: 'cite-tests', content: '# Tests\nCite test commands.', at: 1025, settledAt: 1028, outcome: 'approved' },
        ],
      },
    }
    const inst = mount(SessionTranscript, {
      log,
      sessionId: 'b1',
      bot: roster.byId.b1,
      roster,
      useRoster: s => s(roster),
      actions: team.actions,
    })
    try {
      inst.render()
      assert.ok(notified >= 1, 'SessionTranscript syncs turnFacts to createTeam')
      assert.equal(team.actions.turnFacts('b1').openTurn, 2)
      const tree = inst.render()
      // Delivered file renders name, description, and SaveFileAction button with preserved original index=1.
      assert.match(textOf(tree), /summary\.pdf/)
      assert.match(textOf(tree), /Q4 summary/)
      const saveBtn = all(tree, n => n.type === 'button' && /Save/.test(textOf(n)))[0]
      assert.ok(saveBtn, 'Save button must render')
      calls.length = 0
      sandbox.__testCall = async (endpoint, body) => {
        calls.push([endpoint, body])
        if (endpoint === 'file-download') return { data: '', name: 'summary.pdf', eof: true }
        return {}
      }
      saveBtn.props.onClick()
      await tick()
      assert.equal(calls.some(([ep, body]) => ep === 'file-download' && body?.seq === 3 && body?.index === 1), true, 'SaveFileAction downloads original deliverable index=1')
      // BtwTurnTail renders the closed-turn side chat card right on Turn 1!
      assert.match(textOf(tree), /Quick check\?/)
      // LearningTurnTail renders BOTH pending and settled learning cards on closed Turn 1!
      assert.match(textOf(tree), /skills\/terse-replies/)
      assert.match(textOf(tree), /Remember terse replies/)
      assert.match(textOf(tree), /Approved · cite-tests/)
    } finally {
      inst.unmount()
    }
  } finally {
    unwatch()
  }
})

test('desktop Agent delegation records stay at their original transcript turn when a new greeting arrives', async () => {
  const sessionId = 'agent-delegation-chat'
  const siblingId = 'agent-delegation-sibling'
  const requester = id => ({ kind: 'agent', agentId: 'project', sessionId: id, displayName: 'Project Agent' })
  const delegated = (id, status, extra = {}) => ({ id, workRef: id.toUpperCase(), requester: requester(sessionId), targetBotId: 'writer',
    targetName: 'Writer', revision: 8, status, canAnswer: false, canResume: false, canCancel: false,
    result: `Saved result ${id}`, receiptDelivery: { status: 'delivered' }, ...extra })
  const work = { agentDelegations: [
    delegated('w11', 'done', { anchorTurn: 1 }),
    delegated('w8', 'stopped', { anchorTurn: 1 }),
    delegated('legacy', 'done', { requestCallId: 'delegate-at-turn-1' }),
    delegated('unplaced', 'done'),
    delegated('waiting', 'waiting', { anchorTurn: 1, canAnswer: true, canCancel: true, pendingQuestion: 'Which format?' }),
    delegated('sibling', 'done', { anchorTurn: 1, requester: requester(siblingId) }),
  ] }
  const roster = { ready: true, readOnly: false, bots: [{ id: 'writer', name: 'Writer', sessionId: 'writer', parts: [] }],
    byId: { writer: { id: 'writer', name: 'Writer', sessionId: 'writer', parts: [] } }, rooms: [], roomsById: {},
    agents: [{ id: 'project', name: 'Project Agent', sessions: [sessionId, siblingId] }],
    agentOf: { [sessionId]: 'project', [siblingId]: 'project' }, prefs: { workflows: false }, exchangeTurns: {} }
  const records = [
    { seq: 1, time: 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ORIGINAL-DELEGATION-REQUEST' }] } },
    { seq: 2, time: 1010, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, time: 1020, type: 'tool/call', data: { turn: 1, callId: 'delegate-at-turn-1', name: 'delegate_work', arguments: { to: 'Writer', goal: 'Make a report.' } } },
    { seq: 4, time: 1030, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'delegate-at-turn-1', content: [{ type: 'text', text: 'Delegated work #W11 to Writer.' }] } } },
    { seq: 5, time: 1040, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'ORIGINAL-ACKNOWLEDGEMENT' }] } } },
    { seq: 6, time: 1050, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const logOf = events => applyFrame(emptyLog(), { type: 'snapshot', header: { id: sessionId, cwd: '/isolated/project' }, cursor: events.at(-1).seq,
    hasMore: false, records: events.map(event => ({ type: 'event', event })) }).log
  const team = createTeam()
  const props = { log: logOf(records), sessionId, bot: undefined, classic: true, roster,
    useRoster: pick => pick(roster), useWork: pick => pick(work), actions: team.actions }
  const view = mount(SessionTranscript, props)
  const ids = tree => all(tree, node => node.props?.['data-agent-work'] !== undefined).map(node => node.props['data-agent-work'])
  try {
    view.render()
    let tree = view.render()
    assert.deepEqual(new Set(ids(tree)), new Set(['w11', 'w8', 'legacy']), 'real transcript mounts settled cards only at proven original delegation turn')
    const nextRecords = [...records,
      { seq: 7, time: 2000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'NEW-ORDINARY-GREETING' }] } },
      { seq: 8, time: 2010, type: 'turn/start', data: { turn: 2 } },
      { seq: 9, time: 2020, type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'NEW-ORDINARY-ANSWER' }] } } },
      { seq: 10, time: 2030, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    tree = view.render({ ...props, log: logOf(nextRecords) })
    assert.deepEqual(new Set(ids(tree)), new Set(['w11', 'w8', 'legacy']))
    assert.equal(ids(tree).length, 3, 'newest greeting cannot duplicate old delegation cards')
    const text = textOf(tree)
    assert.ok(text.indexOf('#W11') < text.indexOf('NEW-ORDINARY-GREETING'), 'old completed card stays before the new message')
    assert.ok(text.indexOf('#W8') < text.indexOf('NEW-ORDINARY-GREETING'), 'cancelled card also stays in history')
    assert.doesNotMatch(text, /Saved result unplaced|Which format\?|Saved result sibling/)
    tree = view.render({ ...props, sessionId: siblingId, log: logOf(nextRecords) })
    assert.deepEqual(plain(ids(tree)), ['sibling'], 'the original conversation cannot leak its work into a sibling session')
    await tick()
  } finally { view.unmount() }
})

test('Bot deliverables show Save in the image viewer and keep file cards for failed previews', async () => {
  const calls = []
  const formerCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'file-download') return {}
    calls.push(plain(body))
    if (body.index === 2) throw new Error('file missing')
    const offset = body.offset
    return {
      name: 'shot.PNG', mime: 'image/png', bytes: offset === 0 ? 'YWJj' : 'ZGVm',
      size: 6, nextOffset: offset + 3, done: offset === 3, version: 'one',
    }
  }
  const log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'bot-part', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      { type: 'event', event: { seq: 2, time: 1015, type: 'deliverables/presented', data: {
        files: [{ path: '' }, { path: '/repo/shot.PNG' }, { path: '/repo/missing.png' }, { path: '/repo/report.pdf' }],
      } } },
    ],
  }).log
  const bot = { id: 'bot', name: 'Chief', sessionId: 'bot-part', parts: [] }
  const roster = { bots: [bot], byId: { bot }, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {} }
  const inst = mount(SessionTranscript, { log, sessionId: bot.sessionId, bot, roster, useRoster: select => select(roster), actions: {} })
  let src
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    assert.deepEqual(calls.filter(call => call.index === 1), [
      { sessionId: 'bot-part', seq: 2, index: 1, offset: 0 },
      { sessionId: 'bot-part', seq: 2, index: 1, offset: 3, version: 'one' },
    ])
    assert.deepEqual(calls.filter(call => call.index !== 1), [{ sessionId: 'bot-part', seq: 2, index: 2, offset: 0 }])
    const [preview] = all(tree, node => node.type === 'img')
    assert.equal(preview.props.alt, 'shot.PNG')
    src = preview.props.src
    assert.equal(await (await fetch(src)).text(), 'abcdef')
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 3)
    preview.props.onLoad({ currentTarget: { naturalWidth: 640, naturalHeight: 480 } })
    tree = inst.render()
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 2)
    assert.doesNotMatch(textOf(tree), /shot\.PNG/)
    assert.match(textOf(tree), /missing\.png/)
    const [zoom] = all(tree, node => node.type === 'button' && node.props.className?.includes('dsb-delivered-image'))
    assert.equal(zoom.props.hidden, false)
    zoom.props.onClick()
    const [lightbox] = all(inst.render(), node => node.props?.role === 'dialog')
    assert.equal(lightbox.props['aria-label'], 'shot.PNG')
    const [save] = all(lightbox, node => node.type === 'a' && textOf(node).trim() === 'Save')
    assert.equal(save.props.download, 'shot.PNG')
    assert.equal(save.props.href, src)
    preview.props.onError()
    tree = inst.render()
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 3)
    assert.match(textOf(tree), /shot\.PNG/)
  } finally {
    inst.unmount()
    sandbox.__testCall = formerCall
  }
  await assert.rejects(fetch(src))
})

test('Composer persists drafts across switches, folds long pastes into PasteCard with Put back, and runs @ / reference menus', async () => {
  storageMap.clear()
  forgetKeptFiles()
  const listeners = new Set()
  const feed = {
    on: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    emit: (ev, data) => { for (const fn of listeners) fn(ev, data) },
  }
  const shortcutsOpened = []
  const sentMessages = []
  const roster = {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true },
    bots: [
      { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', parts: [] },
      { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2', parts: [] },
    ],
    byId: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', parts: [] },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2', parts: [] },
    },
    rooms: [], roomsById: {}, questions: {}, views: {}, exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {}, noteLive() {}, send: async (sid, text) => { sentMessages.push([sid, text]) },
      speech: () => undefined, openVoice() {}, clearQuote() {},
      canReferenceChat: () => true,
      referenceChat: (sid, ins) => feed.emit('reference-chat', { sessionId: sid, insertion: ins }),
      openShortcuts: () => shortcutsOpened.push(true),
      turnFacts: () => ({ turns: undefined, openTurn: undefined }),
      watchTurns: () => () => {},
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useSessions: s => s({ ids: [], byId: {} }),
      useSessionStatus: s => s(new Map()),
    },
    chat: feed,
  }

  // 1. Long paste (> PASTE_LIMIT) folds into PasteCard, survives chat switch, and Put back inserts into box.
  const first = mount(Chat, { sessionId: 'b1', team })
  try {
    let tree = first.render()
    const ta = all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] !== undefined)[0]
    ta.props.onChange({ target: { value: 'draft text', selectionStart: 10 } })
    const longText = 'x'.repeat(PASTE_LIMIT + 50)
    let prevented = false
    all(first.render(), n => n.type === 'textarea')[0].props.onPaste({
      clipboardData: { items: [], files: [], getData: () => longText },
      preventDefault() { prevented = true },
    })
    assert.equal(prevented, true)
    tree = first.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 1, 'long paste renders PasteCard')
    assert.ok(storageMap.get(STORAGE.drafts)?.includes('draft text'), 'draft text persisted to localStorage')
  } finally {
    first.unmount()
  }

  // 2. Remounting same chat restores BOTH draft text and PasteCard; clicking Put back moves text into textarea!
  const second = mount(Chat, { sessionId: 'b1', team })
  try {
    let tree = second.render()
    tree = second.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'draft text')
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 1)
    const putBackBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-paste-put')[0]
    putBackBtn.props.onClick()
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 0)
    assert.ok(all(tree, n => n.type === 'textarea')[0].props.value.length > PASTE_LIMIT)

    // 3. Typing "@Wr" opens @ mention listbox; Enter inserts "@Writer ".
    const ta = all(tree, n => n.type === 'textarea')[0]
    ta.props.onChange({ target: { value: 'ask @Wr', selectionStart: 7 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    assert.match(textOf(all(tree, n => n.props?.className === 'dsb-cmenu')[0]), /Writer/)
    let enterPrevented = false
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false },
      preventDefault() { enterPrevented = true },
    })
    assert.equal(enterPrevented, true)
    tree = second.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'ask @Writer ')

    // 4. Typing "/short" opens slash command menu; Enter executes /shortcuts and clears input.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: '/short', selectionStart: 6 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {},
    })
    tree = second.render()
    assert.equal(shortcutsOpened.length, 1)
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '')

    // 5. Blur closes an open @ mention menu so it never sticks over other UI.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'hello @Wr', selectionStart: 9 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onBlur()
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 0, 'textarea blur closes @ menu')

    // 6. "+ -> Reference a chat" bus trigger opens chat reference menu and inserts dsh-session mention.
    team.actions.referenceChat('b1', { start: 0, end: 0 })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.props?.className === 'dsb-cmenu-row')[0].props.onClick()
    tree = second.render()
    assert.match(all(tree, n => n.type === 'textarea')[0].props.value, /^@\[Chat with Writer\]\(dsh-session:/)

    // 7. Cmd/Ctrl+Enter sends even when a composer suggestion menu is visible.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'ping @Wr', selectionStart: 8 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', metaKey: true, shiftKey: false, altKey: false, ctrlKey: false,
      nativeEvent: { isComposing: false }, preventDefault() {},
    })
    await tick()
    tree = second.render()
    assert.deepEqual(sentMessages, [['b1', 'ping @Wr']])
  } finally {
    second.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }

  // 8. A late unmounted send failure must NOT overwrite a newer saved draft on the same chat.
  let rejectLateSend
  const lateTeam = {
    ...team,
    actions: {
      ...team.actions,
      send: () => new Promise((_, reject) => { rejectLateSend = reject }),
    },
  }
  const sending = mount(Chat, { sessionId: 'b1', team: lateTeam })
  try {
    let t1 = sending.render()
    all(t1, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'old send', selectionStart: 8 } })
    t1 = sending.render()
    all(t1, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
  } finally {
    sending.unmount()
  }
  const newer = mount(Chat, { sessionId: 'b1', team })
  try {
    let t2 = newer.render()
    all(t2, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'fresh draft', selectionStart: 11 } })
    newer.render()
    rejectLateSend(new Error('network down'))
    await tick()
    await tick()
    assert.equal(JSON.parse(storageMap.get(STORAGE.drafts)).b1.text, 'fresh draft', 'late failed send must not clobber newer draft')
  } finally {
    newer.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

function subagentFixture({ continuable = true, readOnly = false, running = false } = {}) {
  const calls = []
  const context = { rootSessionId: 'root', parentSessionId: 'parent', sessionId: 'child' }
  let current = { provider: 'sample', model: 'base', reasoningEffort: 'low' }
  const actions = {
    subagentControls: async own => { calls.push(['controls', plain(own)]); return { available: true, continuable, current, running } },
    sendSubagent: async (...args) => { calls.push(['send', ...plain(args)]) },
    stopSubagent: async own => { calls.push(['stop', plain(own)]) },
    selectSubagentModel: async (own, ref, effort) => {
      calls.push(['model', plain(own), ref, effort])
      current = { provider: ref.split('/')[0], model: ref.slice(ref.indexOf('/') + 1), reasoningEffort: effort }
    },
    stageImage: async (...args) => { calls.push(['image', args[0], args[1], args[2]]); return { id: 'staged-child-image' } },
    stageFile: async () => { calls.push(['unexpected-file-stage']); return { id: 'file' } },
    speech: () => undefined, clearQuote() {}, noteLive() {}, noteSent() {},
  }
  const roster = { ready: true, prefs: { enterToSend: true }, bots: [], byId: {}, roomsById: {}, agentOf: { root: 'agent' }, models: [] }
  const hooks = { useRoster: select => select(roster), useUi: select => select({}), useSessions: select => select({ ids: [], byId: {} }) }
  const props = { rootSessionId: context.rootSessionId, entry: { sessionId: context.sessionId, parentSessionId: context.parentSessionId }, actions, hooks, readOnly, running }
  return { calls, context, props }
}

test('a continuable child composer uses dedicated text, image, model and interrupt actions with exact lineage', async () => {
  storageMap.clear()
  forgetKeptFiles()
  sandbox.__testRenderModelMenu = true
  const previousUrl = sandbox.URL
  sandbox.URL = { createObjectURL: () => 'blob:child-image', revokeObjectURL() {} }
  const fixture = subagentFixture({ running: true })
  const inst = mount(SubagentComposer, fixture.props)
  const input = tree => all(tree, node => node.type === 'textarea')[0]
  try {
    assert.equal(input(inst.render()), undefined, 'the child stays locked while its authorization loads')
    await tick()
    inst.render()
    await tick()
    let tree = inst.render()
    assert.ok(input(tree))
    const model = all(tree, node => node.type === 'model-menu-test')[0]
    assert.equal(model.props.bot.model, 'sample/base')
    model.props.onPick('other/family/model')
    await tick()
    await all(inst.render(), node => node.type === 'model-menu-test')[0].props.onPickEffort('high')
    assert.deepEqual(fixture.calls.filter(call => call[0] === 'model'), [
      ['model', fixture.context, 'other/family/model', undefined],
      ['model', fixture.context, 'other/family/model', 'high'],
    ])
    tree = inst.render()
    input(tree).props.onChange({ target: { value: 'Child follow-up', selectionStart: 15 } })
    const file = new FakeFile(['image-bytes'], 'cat.png', { type: 'image/png' })
    all(inst.render(), node => node.type === 'input' && node.props.type === 'file')[0].props.onChange({ target: { files: [file], value: '' } })
    await tick()
    all(inst.render(), node => node.props?.['aria-label'] === 'Queue for next turn')[0].props.onClick()
    await tick()
    assert.deepEqual(fixture.calls.find(call => call[0] === 'send'), ['send', fixture.context, 'Child follow-up', { images: ['staged-child-image'] }])
    assert.deepEqual(fixture.calls.find(call => call[0] === 'image').slice(1), ['image/png', Buffer.from('image-bytes').toString('base64'), 'cat.png'])
    all(inst.render(), node => node.props?.['aria-label'] === 'Stop generating')[0].props.onClick()
    await tick()
    assert.deepEqual(fixture.calls.find(call => call[0] === 'stop'), ['stop', fixture.context])
  } finally {
    inst.unmount()
    sandbox.URL = previousUrl
    sandbox.__testRenderModelMenu = false
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('child drafts stay separate from the parent, generic files never stage, and readonly or one-shot children cannot send', async () => {
  storageMap.clear()
  forgetKeptFiles()
  const fixture = subagentFixture()
  const inst = mount(SubagentComposer, fixture.props)
  const input = tree => all(tree, node => node.type === 'textarea')[0]
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    input(tree).props.onChange({ target: { value: 'Child draft', selectionStart: 11 } })
    tree = inst.render()
    const file = new FakeFile(['text'], 'notes.txt', { type: 'text/plain' })
    all(tree, node => node.type === 'input' && node.props.type === 'file')[0].props.onChange({ target: { files: [file], value: '' } })
    await tick()
    assert.equal(fixture.calls.some(call => call[0] === 'unexpected-file-stage'), false)
    const send = all(inst.render(), node => node.type === 'button' && node.props?.className === 'dsb-send')[0]
    assert.equal(send.props.disabled, true)
    assert.equal(send.props['aria-label'], 'Remove or retry failed attachments')
    assert.equal(fixture.calls.some(call => call[0] === 'send'), false)
    assert.match(textOf(inst.render()), /Subagent messages currently support images and text/)
  } finally { inst.unmount() }
  const draft = JSON.parse(storageMap.get(STORAGE.drafts))
  assert.equal(draft['agent:child'].text, 'Child draft')
  assert.equal(draft['agent:root'], undefined)
  for (const options of [{ continuable: false, running: true }, { readOnly: true, running: true }]) {
    const locked = subagentFixture(options)
    const child = mount(SubagentComposer, locked.props)
    try {
      child.render()
      await tick()
      const tree = child.render()
      assert.equal(input(tree), undefined)
      const stop = all(tree, node => node.type === 'button' && textOf(node) === 'Stop generating')[0]
      assert.equal(Boolean(stop), options.readOnly !== true)
      if (stop) { stop.props.onClick(); await tick(); assert.ok(locked.calls.some(call => call[0] === 'stop')) }
    } finally { child.unmount() }
  }
  storageMap.clear()
  forgetKeptFiles()
})

test('switching child viewers cannot reuse the previous child authorization or accept its late controls response', async () => {
  const fixture = subagentFixture()
  let resolveOldRefresh
  const original = fixture.props.actions.subagentControls
  let firstControls = 0
  fixture.props.actions.subagentControls = async context => {
    if (context.sessionId === 'child') {
      firstControls += 1
      if (firstControls > 1) return new Promise(resolve => { resolveOldRefresh = resolve })
      return original(context)
    }
    return { available: true, continuable: false, running: false, current: null }
  }
  const inst = mount(SubagentComposer, fixture.props)
  const input = tree => all(tree, node => node.type === 'textarea')[0]
  try {
    inst.render()
    await tick()
    assert.ok(input(inst.render()))
    await tick()
    assert.equal(typeof resolveOldRefresh, 'function')
    const next = { ...fixture.props, entry: { ...fixture.props.entry, sessionId: 'one-shot-child' } }
    assert.equal(input(inst.render(next)), undefined, 'the old child capability never enables the next composer')
    await tick()
    assert.equal(input(inst.render(next)), undefined)
    resolveOldRefresh({ available: true, continuable: true, running: false, current: null })
    await tick()
    assert.equal(input(inst.render(next)), undefined, 'a late previous-child refresh cannot change the selected child capability')
  } finally { inst.unmount() }
})

test('installed plugin mentions use the public canonical grammar and preserve labels, package identity and secret masking', () => {
  const bundles = [
    { name: '@sample/helper', installed: true, enabled: false, version: '1.2.3', sourcePath: '/plugins/helper', meta: { title: { en: 'Helper [one]', zh: '助手' }, description: 'Useful actions' } },
    { name: '@sample/uninstalled', installed: false },
    { name: 'invalid package', installed: true },
  ]
  const rows = pluginMentionItems(bundles, 'helper', 'en')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].packageName, '@sample/helper')
  assert.equal(rows[0].version, '1.2.3')
  const segments = tokenizeUserText(rows[0].insertText)
  assert.equal(segments[0].kind, 'plugin')
  assert.equal(segments[0].label, 'Helper [one]')
  assert.equal(segments[0].packageName, '@sample/helper')
  assert.equal(pluginMentionItems(bundles, '', 'zh')[0].title, '助手')
  assert.equal(tokenizeUserText('@[bad](dsh-plugin:invalid package)').some(segment => segment.kind === 'plugin'), false)
  const secret = 'sk-' + 'test1234'.repeat(5)
  const hidden = tokenizeUserText(`@[${secret}](dsh-plugin:@sample/helper)`)
  assert.equal(hidden.some(segment => segment.kind === 'secret'), true)
  assert.equal(hidden.some(segment => segment.kind === 'plugin'), false)
  const menu = buildComposerMenuItems({ mode: 'mention', roster: { ready: true, byId: {}, roomsById: {}, agentOf: { a: 'agent' } }, sessionId: 'a', classicCatalog: { plugins: bundles } })
  assert.match(menu[0].subtitle, /1\.2\.3.*Disabled.*\/plugins\/helper/)
})

test('Agent context rows retain all public forms and unknown producers without exposing source credentials', () => {
  for (const form of ['instructions', 'catalog', 'snapshot', 'notice', 'relay', 'recall']) {
    const source = { kind: 'test-producer', form, apiKey: 'private-value', token: 'also-private', summary: 'A notice', sections: [{ name: 'cwd', text: '/workspace' }] }
    const view = contextPresentation(source, [{ type: 'text', text: 'Context body' }])
    assert.equal(view.form, form)
    assert.equal(JSON.stringify(view).includes('private-value'), false)
    assert.equal(view.text, 'Context body')
  }
  assert.equal(contextPresentation({ kind: 'future', form: 'future' }, [{ type: 'text', text: 'Opaque body' }]).form, 'opaque')
  assert.equal(contextPresentation({ form: 'snapshot', sections: [null, {}] }, []).sections.length, 0)
  const records = [
    { type: 'event', event: { seq: 1, time: 1, type: 'system/message', data: { message: { source: { kind: 'system-prompt', sections: [] }, content: [{ type: 'text', text: 'System text' }] } } } },
    { type: 'event', event: { seq: 2, time: 2, type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [{ type: 'text', text: 'Runtime state' }] } } },
  ]
  const log = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'agent' }, cursor: 2, hasMore: false, records }).log
  assert.equal(buildSessionRows(log, { sessionId: 'agent' }).some(row => row.kind === 'context'), false)
  const agentRows = buildSessionRows(log, { sessionId: 'agent', agentCommands: true })
  assert.equal(agentRows.filter(row => row.kind === 'context').length, 2)
  assert.equal(agentRows.some(row => row.kind === 'user'), false)
})

test('Agent side conversations create once, keep the main selection and reopen without creating another fork', async () => {
  const savedCall = sandbox.__testCall
  const requests = []
  const side = { id: 'side-one', title: 'Side question', parentSessionId: 'agent-main', rootSessionId: 'agent-main' }
  sandbox.__testCall = async (endpoint, body) => {
    requests.push([endpoint, body])
    if (endpoint === 'state') return { bots: [], rooms: [], agents: [{ id: 'a1', name: 'MoMo agent', sessions: ['agent-main'] }], prefs: {} }
    if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 'agent-main', title: 'Main', blank: false }] }
    if (endpoint === 'session-side-create') return { ...side, sessionId: side.id }
    if (endpoint === 'session-side-list') return { rootSessionId: 'agent-main', sessions: [side] }
    return {}
  }
  try {
    const team = createTeam()
    await team.actions.setPrefs({})
    team.actions.openAgentSession('agent-main')
    const first = team.actions.newAgentSideChat('agent-main')
    const repeated = team.actions.newAgentSideChat('agent-main')
    assert.equal(first, repeated)
    await first
    await tick()
    assert.equal(team.snapshots.shown(), 'agent-main')
    assert.equal(team.snapshots.ui().rightPanel.tab, 'agent-side:side-one')
    assert.equal(team.actions.agentSideOwner('side-one').agentId, 'a1')
    team.actions.closeWorkspaceTab('agent-side:side-one')
    assert.equal(team.actions.openAgentSideChat('side-one'), true)
    assert.equal(requests.filter(([endpoint]) => endpoint === 'session-side-create').length, 1)
    assert.equal(requests.some(([endpoint]) => /archive|remove/.test(endpoint)), false)
    assert.deepEqual(Array.from(team.snapshots.roster().agentsById.a1.sessions), ['agent-main'])
  } finally { sandbox.__testCall = savedCall }
})

const runtimeReminder = (scope, id = `${scope}-todo`) => ({
  id, scope, moduleName: '@deepseek-ai/dsh-tool-todo', revision: 'r1',
  values: { reminder: { enabled: false, intervalSteps: 64, maxReminderChars: 16384 } },
})
const runtimeControl = scope => ({
  id: `${scope}-control`, scope, moduleName: '@deepseek-ai/dsh-tool-subagent-control',
  revision: 'r1', values: { interrupt: true },
})
const runtimeButton = (tree, label) => all(tree, node => node.type === 'button' && textOf(node) === label)[0]
const runtimeSwitch = (tree, name) => all(tree, node => node.props?.role === 'switch' && node.props['aria-label'] === name)[0]
const runtimeInterval = tree => all(tree, node => node.type === 'input' && node.props?.min === 1)[0]
const submitRuntime = tree => all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })

test('preset runtime options keep independent drafts and save only the selected preset with its revision', async () => {
  const savedCall = sandbox.__testCall
  const calls = []
  let data = { available: true, writable: true, items: [
    runtimeReminder('custom'), runtimeReminder('standard'), runtimeControl('standard'), runtimeReminder('host'),
  ] }
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'engine-runtime-options') return data
    assert.equal(endpoint, 'engine-runtime-options-set')
    calls.push(body)
    data = { ...data, items: data.items.map(item => item.id === body.id ? { ...item, values: body.values, revision: 'r2' } : item) }
    return data
  }
  const inst = mount(RuntimeOptionsSettings, { agent: true })
  try {
    inst.render(); await tick()
    let tree = inst.render()
    const presets = all(tree, node => node.type === 'button' && node.props?.['aria-pressed'] !== undefined)
    assert.deepEqual(Array.from(presets, textOf), ['host', 'standard', 'custom'])
    assert.equal(presets[0].props['aria-pressed'], true)
    assert.equal(runtimeInterval(tree).props.disabled, true)
    runtimeSwitch(tree, 'Task progress reminders').props.onClick()
    assert.equal(calls.length, 0)
    tree = inst.render()
    runtimeInterval(tree).props.onChange({ target: { value: '0' } })
    tree = inst.render()
    assert.equal(runtimeButton(tree, 'Save').props.disabled, true)
    runtimeInterval(tree).props.onChange({ target: { value: '32' } })
    tree = inst.render()
    runtimeButton(tree, 'standard').props.onClick()
    tree = inst.render()
    assert.equal(runtimeInterval(tree).props.value, '64')
    runtimeSwitch(tree, 'Subagent interruption').props.onClick()
    tree = inst.render()
    runtimeButton(tree, 'host').props.onClick()
    tree = inst.render()
    assert.equal(runtimeInterval(tree).props.value, '32')
    assert.equal(runtimeButton(tree, 'Save').props.disabled, false)
    await submitRuntime(tree)
    await tick()
    assert.deepEqual(plain(calls), [{ id: 'host-todo', expectedRevision: 'r1', values: { reminder: { enabled: true, intervalSteps: 32, maxReminderChars: 16384 } } }])
    tree = inst.render()
    assert.match(textOf(tree), /Settings saved/)
    runtimeButton(tree, 'standard').props.onClick()
    tree = inst.render({ agent: true })
    assert.equal(runtimeSwitch(tree, 'Subagent interruption').props['aria-checked'], false)
    assert.equal(runtimeButton(tree, 'Save').props.disabled, false)
    tree = inst.render({ agent: true, readOnly: true })
    assert.equal(all(tree, node => node.props?.role === 'switch').every(node => node.props.disabled), true)
    assert.equal(runtimeButton(tree, 'Save').props.disabled, true)
  } finally { inst.unmount(); sandbox.__testCall = savedCall }
})

test('preset runtime options preserve a conflicted draft and do not retry a successful write', async () => {
  const savedCall = sandbox.__testCall
  const writes = []
  let data = { available: true, writable: true, items: [
    runtimeControl('standard'), runtimeReminder('standard'), runtimeReminder('standard', 'another-todo'),
  ] }
  const update = (id, patch) => { data = { ...data, items: data.items.map(item => item.id === id ? { ...item, ...patch } : item) } }
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'engine-runtime-options') return data
    assert.equal(endpoint, 'engine-runtime-options-set')
    writes.push(body)
    assert.equal(body.expectedRevision, 'r1')
    if (body.id === 'standard-todo') {
      update(body.id, { revision: 'r2', values: { reminder: { enabled: true, intervalSteps: 128, maxReminderChars: 16384 } } })
      throw Object.assign(new Error('Changed elsewhere'), { code: 'bot/stale' })
    }
    update(body.id, { values: body.values, revision: 'r2' })
    return data
  }
  const inst = mount(RuntimeOptionsSettings, { agent: true })
  try {
    inst.render(); await tick()
    let tree = inst.render()
    const reminders = all(tree, node => node.props?.role === 'switch' && node.props['aria-label'] === 'Task progress reminders')
    assert.equal(reminders.length, 2)
    runtimeSwitch(tree, 'Subagent interruption').props.onClick()
    reminders[0].props.onClick()
    tree = inst.render()
    runtimeInterval(tree).props.onChange({ target: { value: '32' } })
    tree = inst.render()
    const saving = submitRuntime(tree)
    await submitRuntime(tree)
    await saving
    inst.render(); await tick()
    tree = inst.render()
    assert.deepEqual(writes.map(({ id }) => id), ['standard-control', 'standard-todo'])
    assert.match(textOf(tree), /Runtime options changed elsewhere/)
    assert.equal(runtimeInterval(tree).props.value, '32')
    assert.equal(runtimeButton(tree, 'Save').props.disabled, true)
    runtimeButton(tree, 'Discard').props.onClick()
    tree = inst.render()
    assert.equal(runtimeInterval(tree).props.value, '128')
    assert.equal(runtimeSwitch(tree, 'Subagent interruption').props['aria-checked'], false)
    assert.equal(runtimeButton(tree, 'Save').props.disabled, true)
  } finally { inst.unmount(); sandbox.__testCall = savedCall }
})

test('plugin refresh counts real version checks including failures and never updates packages automatically', async () => {
  const seen = []
  const progress = []
  const bundles = [{ name: 'one', installed: true, update: 'registry' }, { name: 'two', installed: true, update: 'registry' }, { name: 'git', installed: true, update: 'git' }, { name: 'absent', installed: false, update: 'registry' }]
  const result = await checkPluginVersions(bundles, async (endpoint, body) => {
    seen.push([endpoint, body.name])
    if (body.name === 'two') throw new Error('Network unavailable')
    return { status: 'listed', versions: [] }
  }, value => progress.push(plain(value)))
  assert.deepEqual(seen, [['engine-plugins-check-version', 'one'], ['engine-plugins-check-version', 'two']])
  assert.deepEqual(progress, [{ checked: 0, total: 2 }, { checked: 1, total: 2 }, { checked: 2, total: 2 }])
  assert.equal(result[1].error, 'Network unavailable')
})

test('plugin update requires review and a server-issued build approval before retrying scripts', async () => {
  const savedCall = sandbox.__testCall
  const requests = []
  sandbox.__testCall = async (endpoint, body) => {
    requests.push([endpoint, body])
    if (endpoint === 'engine-plugins-check-version') return { status: 'listed', versions: [{ version: '2.0.0', bundle: true, tags: [], prerelease: false }] }
    assert.equal(endpoint, 'engine-plugins-update')
    if (!body.buildApproval) return { result: { application: 'failed', pendingBuilds: ['native-addon'] }, buildApproval: 'receipt' }
    return { result: { application: 'applied' } }
  }
  let updated = 0
  const inst = mount(PluginUpdates, { bundles: [{ name: 'one', installed: true, update: 'registry' }], onUpdated: () => { updated += 1 } })
  try {
    let tree = inst.render()
    all(tree, node => node.type === 'button' && textOf(node) === 'Check plugin updates')[0].props.onClick()
    await tick(); tree = inst.render()
    assert.equal(requests.some(([endpoint]) => endpoint === 'engine-plugins-update'), false)
    all(tree, node => node.type === 'button' && textOf(node) === 'Review update')[0].props.onClick()
    tree = inst.render()
    all(tree, node => node.type === 'button' && textOf(node) === 'Confirm update')[0].props.onClick()
    await tick(); tree = inst.render()
    assert.match(textOf(tree), /native-addon/)
    all(tree, node => node.type === 'button' && textOf(node) === 'Allow scripts and update')[0].props.onClick()
    await tick()
    assert.equal(updated, 1)
    assert.equal(requests.filter(([endpoint]) => endpoint === 'engine-plugins-update').length, 2)
    assert.deepEqual(plain(requests.at(-1)[1]), { name: 'one', version: '2.0.0', buildApproval: 'receipt' })
  } finally { inst.unmount(); sandbox.__testCall = savedCall }
})

test('an update that finishes after leaving the plugin list refreshes the parent and releases its lock', async () => {
  const savedCall = sandbox.__testCall
  let finishUpdate
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'engine-plugins-check-version') return { status: 'listed', versions: [{ version: '2.0.0', bundle: true }] }
    assert.equal(endpoint, 'engine-plugins-update')
    return new Promise(resolve => { finishUpdate = resolve })
  }
  const events = []
  const inst = mount(PluginUpdates, {
    bundles: [{ name: 'one', installed: true, update: 'registry' }],
    onUpdated: () => events.push('refreshed'),
    onBusyChange: busy => events.push(busy),
  })
  const click = (tree, label) => all(tree, node => node.type === 'button' && textOf(node) === label)[0].props.onClick()
  try {
    click(inst.render(), 'Check plugin updates')
    await tick()
    click(inst.render(), 'Review update')
    click(inst.render(), 'Confirm update')
    assert.deepEqual(events, [true])
    inst.unmount()
    finishUpdate({ result: { application: 'applied' } })
    await tick()
    assert.deepEqual(events, [true, 'refreshed', false])
  } finally {
    inst.unmount()
    sandbox.__testCall = savedCall
  }
})


test('production desktop Bot and Agent composers expose idle paused workflow tasks', async () => {
  const savedCall = sandbox.__testCall
  try {
    for (const kind of ['bot', 'agent']) {
      const sessionId = `workflow-dock-${kind}`
      const bot = { id: 'writer', name: 'Writer', sessionId }
      const roster = { ready: true, speech: false, bots: kind === 'bot' ? [bot] : [], byId: kind === 'bot' ? { [sessionId]: bot } : {}, rooms: [], roomsById: {}, prefs: {}, agentOf: kind === 'agent' ? { [sessionId]: 'owner' } : {}, agentsById: { owner: { name: 'MoMo agent' } } }
      const calls = []
      const team = {
        actions: { speech: () => undefined, noteSent() {}, noteLive() {}, clearQuote() {}, canReferenceChat: () => false, turnFacts: () => ({ turns: new Map([[1, { turn: 1, status: 'closed' }]]), openTurn: undefined }), watchTurns: () => () => {} },
        hooks: { useRoster: select => select(roster), useUi: select => select({}), useSessions: select => select({ ids: [], byId: {} }), useSessionStatus: select => select(new Map()) },
        chat: { on: () => () => {} },
      }
      sandbox.__testCall = async (endpoint, payload) => {
        calls.push([endpoint, payload])
        return endpoint === 'workflow-runs' ? { runs: [{ id: 'paused-run', title: 'Review before continuing', sessionId, anchorTurn: 1, turn: 1, status: 'needs_verification', steps: [] }], changes: [] } : {}
      }
      const chat = mount(Chat, { sessionId, team })
      try {
        chat.render(); await tick()
        const tree = chat.render()
        assert.match(textOf(tree), /Review before continuing/, kind)
        assert.equal(calls.filter(([endpoint]) => endpoint === 'workflow-runs').length, 1, kind)
      } finally { chat.unmount() }
    }
  } finally { sandbox.__testCall = savedCall }
})

test('desktop Agent composer offers capture only for the active conversation’s latest replayable reply', () => {
  const sessionId = 'workflow-capture-origin'
  const otherId = 'workflow-capture-other'
  const roster = {
    ready: true, prefs: {}, bots: [], byId: {}, rooms: [], roomsById: {},
    agents: [{ id: 'owner', name: 'MoMo Agent', sessions: [sessionId, otherId] }],
    agentOf: { [sessionId]: 'owner', [otherId]: 'owner' },
    agentsById: { owner: { name: 'MoMo Agent' } },
  }
  const { actions } = createTeam()
  const useRoster = select => select(roster)
  const team = {
    actions: { ...actions, speech: () => undefined },
    hooks: {
      useRoster, useUi: select => select({}),
      useSessions: select => select({ ids: [], byId: {} }), useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }
  const event = (seq, type, data) => ({ seq, type, data, time: 1000 + seq })
  const message = (seq, turn, text) => event(seq, 'assistant/message', { turn, step: 1, message: { content: [{ type: 'text', text }] } })
  const complete = (seq, turn) => event(seq, 'turn/end', { turn, reason: { kind: 'completed' } })
  const task = [event(1, 'turn/start', { turn: 1 })]
  for (const [name, args] of [
    ['read', { file_path: 'project.json' }],
    ['write', { file_path: 'report.md', content: 'Report' }],
    ['write', { file_path: 'notes.md', content: 'Notes' }],
  ]) {
    const seq = task.length + 1
    const callId = 'task-' + seq
    task.push(
      event(seq, 'tool/call', { turn: 1, step: 1, callId, name, arguments: args }),
      event(seq + 1, 'tool/result', { turn: 1, step: 1, message: { toolCallId: callId, content: [{ type: 'text', text: 'Done' }] } }),
    )
  }
  task.push(message(8, 1, 'I wrote the report and notes.'))
  const completed = [...task, complete(9, 1)]
  const greeting = [event(10, 'turn/start', { turn: 2 }), message(11, 2, 'Hello!'), complete(12, 2)]
  const logOf = (id, events) => applyFrame(emptyLog(), {
    type: 'snapshot', header: { id, cwd: '/isolated/project' }, cursor: events.at(-1).seq,
    hasMore: false, records: events.map(value => ({ type: 'event', event: value })),
  }).log
  const transcriptProps = { sessionId, log: logOf(sessionId, task), classic: true, roster, useRoster, actions }
  const transcript = mount(SessionTranscript, transcriptProps)
  const otherTranscript = mount(SessionTranscript, { ...transcriptProps, sessionId: otherId, log: logOf(otherId, greeting) })
  const chat = mount(Chat, { sessionId, team })
  const review = tree => all(tree, node => node.type === 'button' && node.props?.className?.includes('bt-workflow-capture-pill'))
  const originalCall = sandbox.__testCall
  const calls = []
  sandbox.__testCall = async (endpoint, payload) => {
    calls.push([endpoint, payload])
    return endpoint === 'workflow-runs' ? { runs: [], changes: [] } : {}
  }
  try {
    transcript.render()
    assert.equal(actions.turnFacts(sessionId).openTurn, 1)
    assert.equal(review(chat.render()).length, 0)
    transcript.render({ ...transcriptProps, log: logOf(sessionId, completed) })
    assert.equal(actions.turnFacts(sessionId).workflowCaptureTurn, 1)
    assert.deepEqual(review(chat.render()).map(pill => textOf(pill).trim()), ['Review steps'])

    otherTranscript.render()
    assert.equal(actions.turnFacts(otherId).workflowCaptureTurn, undefined)
    assert.equal(review(chat.render({ sessionId: otherId, team })).length, 0)
    chat.render({ sessionId, team })
    transcript.render({ ...transcriptProps, log: logOf(sessionId, [...completed, ...greeting]) })
    assert.equal(actions.turnFacts(sessionId).turns.get(2).status, 'closed')
    assert.equal(actions.turnFacts(sessionId).workflowCaptureTurn, undefined)
    assert.equal(review(chat.render()).length, 0)
  } finally {
    chat.unmount()
    otherTranscript.unmount()
    transcript.unmount()
    sandbox.__testCall = originalCall
  }
})

test('desktop workflow evidence tracks native and PTC writes without refreshing on discovery or greetings', () => {
  const start = { seq: 1, type: 'turn/start', data: { turn: 1 } }
  const native = { seq: 2, type: 'tool/call', data: { callId: 'native', name: 'run_workflow' } }
  const result = { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'native', content: [] } } }
  const events = [start, native]
  const initial = extractTurnFacts(events).workflowActivity
  assert.deepEqual(plain(initial), { turn: 1, key: '2:tool/call:native' })
  events.push(result)
  const completed = extractTurnFacts(events).workflowActivity
  assert.deepEqual(plain(completed), { turn: 1, key: '3:tool/result:native' })
  events.push({ seq: 4, type: 'turn/end', data: { turn: 1 } }, { seq: 5, type: 'turn/start', data: { turn: 2 } }, { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Hello!' }] } } })
  assert.deepEqual(plain(extractTurnFacts(events).workflowActivity), plain(completed))
  events.push({ seq: 7, type: 'tool/call', data: { callId: 'search', name: 'tool_search' } }, { seq: 8, type: 'tool/call', data: { callId: 'read', name: 'read_workflow' } })
  assert.deepEqual(plain(extractTurnFacts(events).workflowActivity), plain(completed))
  events.push({ seq: 9, type: 'tool/ptc-dispatch-start', data: { subCallId: 'nested', name: 'workflow_edit' } })
  assert.deepEqual(plain(extractTurnFacts(events).workflowActivity), { turn: 2, key: '9:tool/ptc-dispatch-start:nested' })
  events.push({ seq: 10, type: 'tool/ptc-dispatch', data: { subCallId: 'nested', name: 'workflow_edit' } })
  assert.deepEqual(plain(extractTurnFacts(events).workflowActivity), { turn: 2, key: '10:tool/ptc-dispatch:nested' })
  events.push({ seq: 11, type: 'turn/start', data: { turn: 3 } }, { seq: 12, type: 'tool/ptc-dispatch-start', data: { subCallId: 'hidden', name: 'run_workflow' } })
  const options = { roster: { exchangeTurns: { 'chat': [3] } }, sessionId: 'chat' }
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 2, key: '10:tool/ptc-dispatch:nested' })
  events.push({ seq: 13, type: 'tool/ptc-dispatch', data: { subCallId: 'hidden', name: 'run_workflow' } })
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 2, key: '10:tool/ptc-dispatch:nested' })
  events.push({ seq: 14, type: 'turn/start', data: { turn: 4 } }, { seq: 15, type: 'tool/ptc-dispatch', data: { subCallId: 'nested', name: 'workflow_edit' } })
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 2, key: '15:tool/ptc-dispatch:nested' }, 'late results retain the original tool turn')
  events.push({ seq: 16, type: 'tool/ptc-dispatch-start', data: { subCallId: 'nested', name: 'workflow_edit' } })
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 4, key: '16:tool/ptc-dispatch-start:nested' }, 'a new invocation may reuse an earlier call id')
  events.push({ seq: 17, type: 'tool/ptc-dispatch-start', data: { subCallId: 'nested', name: 'read_workflow' } }, { seq: 18, type: 'tool/ptc-dispatch', data: { subCallId: 'nested', name: 'read_workflow' } })
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 4, key: '16:tool/ptc-dispatch-start:nested' }, 'a reused discovery id cannot refresh workflow activity')
  events.push({ seq: 19, type: 'tool/call', data: { callId: 'native', name: 'run_workflow', turn: 4 } })
  assert.deepEqual(plain(extractTurnFacts(events, options).workflowActivity), { turn: 4, key: '19:tool/call:native' })
  assert.equal(extractTurnFacts([{ seq: 1, type: 'tool/call', data: { callId: 'unknown', name: 'run_workflow' } }]).workflowActivity, undefined)
})
