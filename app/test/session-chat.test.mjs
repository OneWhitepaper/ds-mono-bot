import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const fixture = JSON.parse(readFileSync(
  new URL('../../ds-bot/test/fixtures/recorded/dsh-follow-0.2.2-rc.1.json', import.meta.url),
  'utf8',
))

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const deepViewReact = fileURLToPath(import.meta.resolve('deep-view/react'))
const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts, streaming, msgKey, legacyMsgKeys, sessionId, turn, messageId }) => ({ type: 'bubbles', props: {
      texts, streaming, msgKey, legacyMsgKeys, children: texts,
      'data-bt-message-session': sessionId, 'data-bt-message-turn': turn, 'data-bt-message-role': 'response', 'data-bt-message-id': messageId,
    } })
    export const ThinkingRow = ({ text, live, ms, viewKey }) => ({ type: 'thinking', props: { text, live, ms, viewKey, children: [text] } })
    export const AgentActivityRow = ({ items, live, viewKey }) => ({ type: 'agent-activity', props: { items, live, viewKey, children: items ?? [] } })
    export const EarlierParts = ({ sessionId }) => ({ type: 'earlier-parts', props: { sessionId, children: ['earlier-parts:' + sessionId] } })
    import { createElement } from 'react'
    import { ReadAloudButton as Reader } from 'real-cells'
    export const ReadAloudButton = props => createElement(Reader, { ...props, hoverGroup: null })
    export const PartLine = ({ time }) => ({ type: 'part-line', props: { time, children: [] } })
    export const NewDivider = () => ({ type: 'new-divider', props: { className: 'bt-new-sep', children: [] } })
    export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && Number.isFinite(time) && time > visit.seen && time <= visit.entered
    export const ChatRows = (props) => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = ({ children }) => ({ type: 'shimmer', props: { children: [children] } })
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const isBotTool = name => ['show_view', 'ask_user', 'request_secret', 'message_bot', 'cua', 'computer_handoff'].includes(name)
    export const ToolCell = ({ node, sessionId, useHeldCards, actions }) => {
      const root = node?.data?.root
      const heldCards = useHeldCards?.(state => state?.[sessionId])
      const calls = []
      const seen = new Set()
      const visit = (c) => {
        if (!c || seen.has(c)) return
        seen.add(c)
        calls.push(c)
        for (const child of c.subCalls ?? []) visit(child)
      }
      visit(root)
      const running = root?.kind === 'tool-result' ? undefined : calls.findLast(c => c.kind !== 'tool-result')
      if (running && typeof actions?.noteLive === 'function') {
        actions.noteLive(sessionId, 'tool:' + (root?.callId ?? node?.key), { label: running.name || running.call?.name || 'tool' })
      }
      const drawn = calls.filter(c => isBotTool(c.name || c.call?.name))
      if (drawn.length === 0) return { type: 'span', props: { hidden: true, 'data-bt-empty': true, children: [] } }
      return {
        type: 'fragment',
        props: {
          children: drawn.map((call) => {
            const name = call.name || call.call?.name
            if (name === 'show_view') {
              return {
                type: 'widget-cell',
                props: { callId: call.callId, title: call.args?.text?.('title'), done: call.kind === 'tool-result', isError: call.isError === true, heldCards, children: ['widget:' + (call.args?.text?.('title') ?? call.callId)] },
              }
            }
            return { type: 'bot-tool-cell', props: { toolName: name, callId: call.callId, sessionId, heldCards, children: ['bot-tool:' + name] } }
          }),
        },
      }
    }
  `,
  'widget-cell.js': `
    export const ClosedView = () => null
    export const TranscriptView = () => null
    export const WidgetCell = ({ callId, args, done, isError, heldCards }) => ({
      type: 'widget-cell',
      props: { callId, title: args?.text?.('title'), done, isError, heldCards, children: ['widget:' + (args?.text?.('title') ?? callId)] },
    })
    export const ViewTail = ({ ctx }) => ({ type: 'widget-dock', props: { sessionId: ctx?.sessionId, hasHeldHook: typeof ctx?.use?.heldCards === 'function', children: [] } })
    export const AnsweredReply = ({ node }) => ({
      type: 'answered-reply',
      props: { data: node?.data, children: ['answered:' + (node?.data?.questions?.[0]?.question ?? node?.data?.views?.[0]?.title ?? 'ok')] },
    })
    export const ViewCard = () => null
  `,
  'model-menu.js': 'export const useAgentModels = () => [false, async () => [], null]\nexport const ModelChoiceTail = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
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

// Bundle all DM session modules together so we test the real client code (including real
// `session-log.js`, `@deepseek-ai/dsh-llm/assistant-stream`, and `@deepseek-ai/dsh-util-values`).
const entryCode = `
  export { applyFrame, addPage, emptyLog, transcriptOf, writingBlocks } from '../ds-bot/src/client/session-log.js'
  export { openSessionFollow } from './ui/src/api.js'
  export { createSlotRegistry, SlotErrorBoundary, TOOL_VIEW_SLOT, CHAT_NODE_SLOT } from './ui/src/slots.js'
  export { buildSessionRows, makeToolArgs, splitReasoning, streamReasoningMs } from './ui/src/session-transcript.js'
  export { ToolCallCard, argSummary, clipLongText, formatArgs, formatResult } from './ui/src/tool-card.js'
  export { SessionTranscript, advanceReplyWatermark, useSessionFollow } from './ui/src/session-chat.js'
  export { buildSessionTrace } from './ui/src/session-trace-model.js'
  export { Chat } from './ui/src/chat.js'
  export { ClassicSidebar, ClassicHeader } from './ui/src/classic-sidebar.js'
  export { ContextMenu } from '../ds-bot/src/client/context-menu.js'
  export { AgentSummaryDock } from './ui/src/agent-summary.js'
  export { createTeam } from './ui/src/team.js'
`
const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  plugins: [{
    name: 'session-chat-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^real-cells$/ }, () => ({ path: fileURLToPath(new URL('../../ds-bot/src/client/cells.js', import.meta.url)) }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /^deep-view\/react$/ }, () => ({ path: deepViewReact }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'session-chat-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'session-chat-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'session-chat-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

// Lightweight React stand-in supporting per-component-path hook slots (like Fiber),
// class error boundaries, React.memo objects, and subscriptions.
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
  style: {}, scrollHeight: 400, scrollTop: 0, clientHeight: 400, selectionStart: 0, selectionEnd: 0,
  focus() {}, closest: () => null, contains: () => false, querySelector: () => null,
  addEventListener() {}, removeEventListener() {}, abort() {},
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
  lazy: () => () => null,
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial === null ? field : initial })),
  useEffect: effect, useLayoutEffect: effect,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'id' })).id,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

function createFetchControl() {
  let impl = null
  const calls = []
  const streams = []
  const encoder = new TextEncoder()
  const reset = () => {
    for (const s of streams) s.close()
    streams.length = 0
    calls.length = 0
    impl = null
  }
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts })
    if (impl) return impl(url, opts)
    const queue = []
    let waiter = null
    let closed = false
    let cancelled = false
    const finish = () => {
      if (closed) return
      closed = true
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }) }
    }
    opts.signal?.addEventListener?.('abort', finish)
    const entry = {
      url,
      aborted: () => Boolean(opts.signal?.aborted),
      cancelled: () => cancelled,
      pushRaw(raw) {
        if (closed) return
        const chunk = encoder.encode(raw)
        if (waiter) { const w = waiter; waiter = null; w({ value: chunk, done: false }) }
        else queue.push(chunk)
      },
      push(event, data) { this.pushRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) },
      close: finish,
    }
    streams.push(entry)
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (closed) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          cancel: () => { cancelled = true; finish(); return Promise.resolve() },
        }),
      },
    }
  }
  return {
    fetch, calls, streams, reset,
    setImpl: (fn) => { impl = fn },
    latest: () => streams.at(-1),
  }
}

const fetchCtrl = createFetchControl()
const recordedTimers = []
const activeIntervals = new Set()
after(() => { for (const timer of activeIntervals) clearInterval(timer) })
const portalTargets = []
const module = { exports: {} }
const sandbox = {
  module, exports: module.exports,
  __testCall: async () => ({ records: [], hasMore: false }),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, target) => { portalTargets.push(target); return node } }
    throw new Error(`no platform module ${name}`)
  },
  AbortController, AbortSignal, TextDecoder, URLSearchParams,
  console: { error() {}, warn() {}, log() {} },
  window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
  document: { querySelector: () => null, body: { toggleAttribute() {}, removeAttribute() {} }, activeElement: null, addEventListener() {}, removeEventListener() {}, documentElement: { addEventListener() {}, removeEventListener() {} } },
  navigator: { language: 'en' },
  setTimeout: (fn, ms, ...args) => { recordedTimers.push(ms); return setTimeout(fn, ms, ...args) },
  clearTimeout,
  setInterval: (fn, ms, ...args) => {
    const timer = setInterval(fn, ms, ...args)
    activeIntervals.add(timer)
    return timer
  },
  clearInterval: timer => { activeIntervals.delete(timer); clearInterval(timer) },
  requestAnimationFrame: fn => setImmediate(() => fn(0)), cancelAnimationFrame: id => clearImmediate(id), performance: { now: () => 0 },
  fetch: (...args) => fetchCtrl.fetch(...args),
}
runInNewContext(outputFiles[0].text, sandbox)
const {
  applyFrame, addPage, emptyLog,
  openSessionFollow,
  createSlotRegistry, TOOL_VIEW_SLOT, CHAT_NODE_SLOT,
  buildSessionRows, makeToolArgs, argSummary, clipLongText, ToolCallCard,
  SessionTranscript, advanceReplyWatermark, useSessionFollow, buildSessionTrace, Chat, ClassicSidebar, ClassicHeader, ContextMenu,
  AgentSummaryDock, createTeam,
} = module.exports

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
        const inst = cell.inst
        if (typeof fn.getDerivedStateFromProps === 'function') {
          const patch = fn.getDerivedStateFromProps(node.props, inst.state)
          if (patch) inst.state = { ...inst.state, ...patch }
        }
        inst.props = node.props
        try {
          return expand(inst.render(), id)
        } catch (error) {
          if (typeof fn.getDerivedStateFromError === 'function') {
            inst.state = { ...inst.state, ...fn.getDerivedStateFromError(error) }
            inst.componentDidCatch?.(error)
            return expand(inst.render(), id)
          }
          throw error
        }
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  return { ...node, props: { ...node.props, children: node.props.children.map((child, idx) => expand(child, `${path}.${idx}`)) } }
}

const mount = (Component, props) => {
  const instance = {
    fibers: new Map(), fiber: null, effects: [], props,
    render(next = instance.props) {
      instance.props = next
      current = instance
      const out = expand(react.createElement(Component, next), 'root')
      current = undefined
      instance.tree = out
      for (const run of instance.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const bucket of instance.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
  return instance
}

const all = (node, check) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.props?.children, check)]
}
const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return textOf(node.props?.children)
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))

test('real recorded DSH 0.2.2-rc.1 replay projects user, thinking, streaming, flicker-free tool lifecycle, and replies cleanly', () => {
  let log = emptyLog()
  const snapshots = {}
  for (let i = 0; i < fixture.live.length; i += 1) {
    const entry = fixture.live[i]
    assert.equal(entry.event, 'frame')
    const res = applyFrame(log, entry.data)
    assert.equal(res.reopen, false, `frame ${i} should not gap-reopen`)
    log = res.log
    if (i === 16 || i === 19 || i === 23 || i === 36 || i === 40 || i === 41 || i === 42 || i === 43 || i === 56) {
      snapshots[i] = buildSessionRows(log, { sessionId: 'session-main' })
    }
  }

  // Frame 16: streaming reasoning live, no text yet, all 4 DSH system injections filtered out.
  assert.deepEqual(plain(snapshots[16].map(r => r.kind)), ['user', 'assistant'])
  assert.equal(snapshots[16][0].text, '想想下一步')
  assert.equal(snapshots[16][1].streaming, true)
  assert.equal(snapshots[16][1].thinkingLive, true)
  assert.match(snapshots[16][1].reasoning, /目标、约束、下一步/)
  assert.deepEqual(plain(snapshots[16][1].texts), [])

  // Frame 19: streaming reply text arrived -> thinkingLive switches off.
  assert.equal(snapshots[19][1].streaming, true)
  assert.equal(snapshots[19][1].thinkingLive, false)
  assert.match(snapshots[19][1].texts[0], /建议分三步走/)

  // Frame 23: committed assistant/message replaces live stream without duplication.
  assert.deepEqual(plain(snapshots[23].map(r => r.kind)), ['user', 'assistant'])
  assert.equal(snapshots[23][1].streaming, false)
  assert.equal(typeof snapshots[23][1].reasoningMs, 'number')
  assert.match(snapshots[23][1].reasoning, /目标、约束、下一步/)
  assert.match(snapshots[23][1].texts[0], /建议分三步走/)

  // Frames 36 -> 40 -> 41 -> 42 -> 43: tool call stays mounted under `call:call-2-0`
  // across the committed `assistant/message` (frame 40) and stream end (frame 41) gap
  // with zero unmount flicker before `tool/call` (frame 42) and `tool/result` (frame 43).
  for (const frameIndex of [36, 40, 41]) {
    const tools = snapshots[frameIndex].filter(r => r.kind === 'tool')
    assert.equal(tools.length, 1, `frame ${frameIndex} must keep tool card mounted`)
    assert.equal(tools[0].key, 'call:call-2-0')
    assert.equal(tools[0].toolName, 'list_bots')
    assert.equal(tools[0].phase, 'preparing')
  }

  const startTools = snapshots[42].filter(r => r.kind === 'tool')
  assert.equal(startTools.length, 1)
  assert.equal(startTools[0].key, 'call:call-2-0')
  assert.equal(startTools[0].phase, 'start')

  const doneTools = snapshots[43].filter(r => r.kind === 'tool')
  assert.equal(doneTools.length, 1)
  assert.equal(doneTools[0].key, 'call:call-2-0')
  assert.equal(doneTools[0].phase, 'result')
  assert.equal(doneTools[0].block.kind, 'tool-result')
  assert.equal(doneTools[0].block.call?.name, 'list_bots')
  assert.equal(doneTools[0].block.callTime, 1795239010695)
  assert.equal(doneTools[0].block.isError, false)
  assert.match(doneTools[0].block.content[0].text, /Chief/)

  // Frame 56: complete two-turn transcript with zero system injections or duplicates (including turn-tail anchors).
  assert.deepEqual(plain(snapshots[56].map(r => r.kind)), ['user', 'assistant', 'turn-tail', 'user', 'tool', 'assistant', 'turn-tail'])
  assert.equal(snapshots[56][3].text, '看看团队')
  assert.match(snapshots[56][5].texts[0], /Chief/)

  // Reconnect + page pagination merges seqs 10..16 without leaking system prompts.
  let reconnected = emptyLog()
  for (const entry of fixture.reconnect) reconnected = applyFrame(reconnected, entry.data).log
  const beforeRows = buildSessionRows(reconnected)
  const paged = addPage(reconnected, fixture.page)
  const afterRows = buildSessionRows(paged)
  assert.equal(paged.events[0].seq, 10)
  assert.equal(paged.hasMore, true)
  assert.deepEqual(plain(afterRows.map(r => r.key)), plain(beforeRows.map(r => r.key)))
})

test('desktop turn tails preserve completion and native or PTC action evidence for workflow capture', () => {
  for (const kind of ['text', 'native', 'ptc', 'subagent', 'failed', 'partial']) {
    const events = []
    const push = (type, data) => events.push({ type, seq: events.length, time: 1000 + events.length, data })
    if (kind !== 'partial') push('turn/start', { turn: 1 })
    if (['native', 'ptc', 'subagent'].includes(kind)) {
      push('tool/call', { turn: 1, step: 1, callId: 'root', name: kind === 'ptc' ? 'run_code' : kind === 'subagent' ? 'subagent' : 'write_file', arguments: '{}' })
      if (kind === 'ptc') {
        push('tool/ptc-dispatch-start', { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'write_file', arguments: { path: 'report.txt' } })
        push('tool/ptc-dispatch', { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'write_file', content: [], isError: false })
      }
      push('tool/result', { turn: 1, step: 1, callId: 'root', message: { source: { kind: 'tool', callId: 'root' }, content: [], isError: false } })
    }
    push('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Done' }] } })
    const reason = kind === 'failed' ? 'error' : 'completed'
    push('turn/end', { turn: 1, reason: { kind: reason } })
    const log = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 's1', cwd: '/repo' }, cursor: events.length, hasMore: kind === 'partial', records: events.map(event => ({ type: 'event', event })) }).log
    const tail = buildSessionRows(log, { sessionId: 's1' }).find(row => row.kind === 'turn-tail')
    assert.equal(tail.turnInfo.end.data.reason.kind, reason, kind)
    const process = tail.turnInfo.data?.get('turn-process')
    assert.equal(process?.toolCallCount, kind === 'partial' ? undefined : kind === 'native' || kind === 'ptc' ? 1 : 0, kind)
    assert.equal(process?.subagentCount, kind === 'partial' ? undefined : kind === 'subagent' ? 1 : 0, kind)
    assert.equal(tail.turnInfo.workflowTools?.length, kind === 'partial' ? undefined : ['native', 'ptc', 'subagent'].includes(kind) ? 1 : 0, kind)
    if (kind === 'native') assert.equal(tail.turnInfo.workflowTools[0].name, 'write_file')
    if (kind === 'ptc') assert.equal(tail.turnInfo.workflowTools[0].subCalls[0].name, 'write_file')
  }
})

test('saved Agent receipts retain their work identity and ordinary Bot replies retain their row shape', () => {
  const agentRequester = { kind: 'agent', agentId: 'agent-a', sessionId: 'chat-a', key: 'agent:agent-a:chat-a', displayName: 'MoMo Agent' }
  const source = { kind: 'bot', form: 'relay', role: 'reply', senderSessionId: 'chief', senderName: 'Chief', replyTo: 'agent-work:1', workRef: 'W9' }
  const records = [
    { ...source, agentRequester },
    { ...source, role: 'ask_back', agentRequester, askWork: source.replyTo },
    { ...source, agentRequester: { kind: 'bot' } },
    source,
  ].map((source, i) => ({
    type: 'event',
    event: { seq: i + 1, time: 1000 + i, type: 'user/message', data: { turn: i + 1, source, content: [{ type: 'text', text: 'Ready' }] } },
  }))
  const log = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'chat-a' }, cursor: records.length, hasMore: false, records }).log
  const rows = buildSessionRows(log, { sessionId: 'chat-a', classic: true }).filter(row => row.kind === 'event')
  assert.deepEqual(plain(rows.map(row => row.eventKind)), ['reply', 'ask_back', 'reply', 'reply'])
  for (const row of rows.slice(0, 2)) {
    assert.deepEqual(plain(row.agentRequester), agentRequester)
    assert.equal(row.botId, source.senderSessionId)
    assert.equal(row.workId, source.replyTo)
    assert.equal(row.workRef, source.workRef)
  }
  for (const row of rows.slice(2)) {
    assert.equal(row.botId, 'chief')
    for (const field of ['agentRequester', 'workId', 'workRef']) assert.equal(Object.hasOwn(row, field), false)
  }
})

test('buildSessionRows obeys real DSH PTC contract, settles interrupted calls, and projects compaction + card answers', () => {
  const answerPayload = JSON.stringify({
    kind: 'answer_to_pending_question',
    tool: 'ask_user',
    callId: 'ask-1',
    questions: [{ id: 'q1', question: 'Pick one?', options: [{ label: 'Alpha' }], multiSelect: false }],
    answers: [{ id: 'q1', selected: ['Alpha'] }],
  })
  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 20,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'compaction/summary', seq: 0, time: 1000, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'Earlier summary' }], shadowedSeqs: [1, 2, 3, 4], shadowedTokenCount: 1200 } } },
      { type: 'event', event: { type: 'user/message', seq: 1, time: 1000, surfaceOp: 'replace', data: { source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: [{ type: 'text', text: 'Earlier summary' }] } } },
      // Turn 2 is hidden (Bot-to-Bot exchange turn).
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 2000, data: { turn: 2 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 2001, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'internal reply' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 2002, data: { turn: 2, reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } } },
      // Turn 3: real DSH PTC contract (`tool/call` root + `tool/ptc-dispatch-start` & `tool/ptc-dispatch`
      // keyed by `subCallId`), plus truncated-start `tool/ptc-dispatch`, orphan `tool/result`,
      // an interrupted in-flight `tool/call`, and an undispatched `preparing` tool call.
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 3000, data: { turn: 3 } } },
      { type: 'event', event: { type: 'step/start', seq: 6, time: 3001, data: { turn: 3, step: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 7, time: 3002, data: { source: { kind: 'user-question-reply', callId: 'ask-1', outcome: 'answered' }, content: [{ type: 'text', text: answerPayload }] } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: 3005, data: { turn: 3, step: 1, meta: { lines: 2 }, message: { source: { kind: 'tool', callId: 'orphan-1' }, toolCallId: 'orphan-1', content: [{ type: 'text', text: 'stale output' }], isError: true, error: { code: 'TIMEOUT' } } } } },
      { type: 'event', event: { type: 'tool/call', seq: 9, time: 3010, data: { turn: 3, step: 1, callId: 'root-1', name: 'run_code', arguments: '{"code":"list()"}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 10, time: 3011, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:0', name: 'read_file', arguments: { path: 'a.txt' } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 11, time: 3012, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:0', name: 'read_file', arguments: { path: 'a.txt' }, content: [{ type: 'text', text: 'hello' }], isError: false, meta: { bytes: 5 } } } },
      // Truncated-start PTC dispatch still attaches to parent with name & arguments preserved.
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: 3013, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:1', name: 'grep', arguments: { pattern: 'foo' }, content: [{ type: 'text', text: 'match' }], isError: false, meta: { count: 1 } } } },
      { type: 'event', event: { type: 'tool/result', seq: 13, time: 3020, data: { turn: 3, step: 1, meta: { exitCode: 0 }, message: { source: { kind: 'tool', callId: 'root-1' }, toolCallId: 'root-1', content: [{ type: 'text', text: 'done' }], isError: false } } } },
      // Open tool/call + undispatched preparing call when turn is interrupted.
      { type: 'event', event: { type: 'assistant/message', seq: 14, time: 3021, data: { turn: 3, step: 1, message: { content: [{ type: 'tool-call', id: 'never-ran', name: 'bash', arguments: '{"cmd":"sleep 9"}' }] } } } },
      { type: 'event', event: { type: 'tool/call', seq: 15, time: 3022, data: { turn: 3, step: 1, callId: 'stuck-1', name: 'bash', arguments: '{"cmd":"tail"}' } } },
      { type: 'event', event: { type: 'turn/end', seq: 16, time: 3025, data: { turn: 3, reason: { kind: 'interrupted' } } } },
      // Turn 4: signed-out hook abort.
      { type: 'event', event: { type: 'turn/start', seq: 17, time: 4000, data: { turn: 4 } } },
      { type: 'event', event: { type: 'turn/end', seq: 18, time: 4005, data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'deepseek-account/signed-out' } } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const rows = buildSessionRows(log, { roster: { exchangeTurns: { s1: [2] } }, sessionId: 's1' })

  // Undispatched `never-ran` preparing call was removed on turn/end; `stuck-1` settled as Interrupted.
  assert.deepEqual(plain(rows.map(r => r.kind)), ['compaction', 'answer', 'tool', 'tool', 'tool', 'turn-error', 'turn-tail', 'turn-error', 'turn-tail'])
  assert.equal(rows[0].shadowedItemCount, 4)
  assert.equal(rows[0].summary, 'Earlier summary')
  assert.equal(rows[1].data.questions[0].question, 'Pick one?')

  // Orphan tool result keeps call: null, meta, and error flag.
  assert.equal(rows[2].callId, 'orphan-1')
  assert.equal(rows[2].block.call, null)
  assert.equal(rows[2].block.isError, true)
  assert.deepEqual(plain(rows[2].block.meta), { lines: 2 })

  // Root PTC call holds pure ToolCallBlock[] directly in `block.subCalls` (both normal and truncated-start).
  const root = rows[3]
  assert.equal(root.callId, 'root-1')
  assert.equal(root.phase, 'result')
  assert.deepEqual(plain(root.block.meta), { exitCode: 0 })
  assert.equal(root.block.subCalls.length, 2)
  assert.equal(root.block.subCalls[0].kind, 'tool-result')
  assert.equal(root.block.subCalls[0].callId, 'root-1:ptc:0')
  assert.equal(root.block.subCalls[0].name, 'read_file')
  assert.equal(root.block.subCalls[0].callTime, 3011)
  assert.equal(root.block.subCalls[0].args.text('path'), 'a.txt')
  assert.deepEqual(plain(root.block.subCalls[0].meta), { bytes: 5 })
  assert.equal(root.block.subCalls[1].callId, 'root-1:ptc:1')
  assert.equal(root.block.subCalls[1].name, 'grep')
  assert.equal(root.block.subCalls[1].callTime, null)
  assert.equal(root.block.subCalls[1].args.text('pattern'), 'foo')
  assert.deepEqual(plain(root.block.subCalls[1].meta), { count: 1 })

  // Interrupted open `tool/call` settled to error instead of remaining Running forever.
  assert.equal(rows[4].callId, 'stuck-1')
  assert.equal(rows[4].phase, 'result')
  assert.equal(rows[4].block.isError, true)
  assert.equal(rows[4].block.error.code, 'interrupted')

  assert.equal(rows[5].error.code, 'INTERRUPTED')
  assert.equal(rows[7].error.code, 'ACCOUNT_SIGNED_OUT')
})

test('slots support React.memo, orphan tools skip unkeyed slots, streaming PartialArguments summarizes incomplete JSON, and errors isolate with Retry', () => {
  // Streaming partial JSON still produces a summary via real PartialArguments.
  const partialArgs = makeToolArgs('{"command":"git status --sh', { sealed: false })
  assert.equal(argSummary(partialArgs), 'git status --sh')

  // Long result folding (>12 lines).
  const manyLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n')
  const clipped = clipLongText(manyLines)
  assert.equal(clipped.folded, true)
  assert.equal(clipped.lines, 20)
  assert.match(clipped.shown, /line-12\n…$/)

  const registry = createSlotRegistry()
  const received = []
  let shouldThrow = false
  // Register an unkeyed slot AND a React.memo keyed slot.
  registry.register({ name: TOOL_VIEW_SLOT }, () => react.createElement('div', null, 'UNKEYED_SHOULD_NOT_HIT_ORPHAN'))
  const MemoListView = react.memo((props) => {
    if (shouldThrow) throw new Error('plugin boom')
    const disc = props.useDisclosure()
    received.push({ callId: props.callId, toolName: props.toolName, cwd: props.cwd, phase: props.phase, keys: Object.keys(disc).sort() })
    return react.createElement('div', { className: 'custom-slot' }, `custom:${props.toolName}:${disc.expanded}`)
  })
  registry.register({ name: TOOL_VIEW_SLOT, key: 'list_bots' }, MemoListView)

  const listEntry = {
    key: 'call:c1', callId: 'c1', toolName: 'list_bots', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'c1', name: 'list_bots', args: makeToolArgs('{}'), call: { name: 'list_bots', argsRaw: '{}' }, callTime: 1000, time: 2500, content: [{ type: 'text', text: 'ok' }], isError: false, subCalls: [] },
  }
  const orphanEntry = {
    key: 'call:o1', callId: 'o1', toolName: '', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'o1', name: '', args: makeToolArgs(''), call: null, callTime: null, time: 2500, content: [{ type: 'text', text: 'orphan result' }], isError: false, subCalls: [] },
  }
  const otherEntry = {
    key: 'call:c2', callId: 'c2', toolName: 'bash', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'c2', name: 'bash', args: makeToolArgs('{"cmd":"echo hi"}'), call: { name: 'bash', argsRaw: '{"cmd":"echo hi"}' }, callTime: 1000, time: 3000, content: [{ type: 'text', text: manyLines }], isError: false, subCalls: [] },
  }

  // Memoized custom slot receives DSH ToolCallOwnerProps + outer anchor wrapper.
  const customMount = mount(ToolCallCard, { entry: listEntry, cwd: '/repo', registry })
  const customTree = customMount.render()
  assert.match(textOf(customTree), /custom:list_bots:false/)
  assert.equal(customTree.props['data-bt-anchor-key'], 'call:c1')
  assert.equal(customTree.props['data-bt-call-id'], 'c1')
  assert.deepEqual(plain(received[0]), { callId: 'c1', toolName: 'list_bots', cwd: '/repo', phase: 'result', keys: ['expanded', 'setExpanded', 'toggle'] })

  // Throwing slot is isolated by SlotErrorBoundary and recovers on Retry.
  shouldThrow = true
  const errTree = customMount.render()
  assert.match(textOf(errTree), /This view could not be shown/)
  const retryBtn = all(errTree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn)
  shouldThrow = false
  retryBtn.props.onClick()
  assert.match(textOf(customMount.render()), /custom:list_bots:false/)

  // Orphan tool/result with empty toolName never matches an unkeyed slot registration.
  const orphanMount = mount(ToolCallCard, { entry: orphanEntry, cwd: '/repo', registry })
  const orphanTree = orphanMount.render()
  assert.doesNotMatch(textOf(orphanTree), /UNKEYED_SHOULD_NOT_HIT_ORPHAN/)
  assert.match(textOf(orphanTree), /Tool call · o1/)

  // Unregistered tool falls back to GenericToolCard with expand + long-result fold toggle.
  const genericMount = mount(ToolCallCard, { entry: otherEntry, cwd: '/repo', registry })
  let tree = genericMount.render()
  assert.match(textOf(tree), /bash/)
  assert.match(textOf(tree), /echo hi/)
  assert.match(textOf(tree), /2s/)
  const head = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0]
  head.props.onClick()
  tree = genericMount.render()
  assert.match(textOf(tree), /line-12/)
  assert.doesNotMatch(textOf(tree), /line-20/)
  const foldBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-fold')[0]
  assert.ok(foldBtn)
  assert.match(textOf(foldBtn), /Show all 20 lines/)
  foldBtn.props.onClick()
  tree = genericMount.render()
  assert.match(textOf(tree), /line-20/)
})

test('openSessionFollow handles split CRLF frames, reader cancel on end, backoff on SSE errors, and reopen() inside terminal error callback', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let reopenedOnTerminal = false
  let cursor = -1
  let handle
  handle = openSessionFollow({ sessionId: 'b1', max: 20, after: () => cursor }, (event, data) => {
    events.push([event, data])
    // Verify reopen() called synchronously inside a terminal HTTP error callback is NOT swallowed.
    if (event === 'error' && data?.code === 'bot/not-found' && !reopenedOnTerminal) {
      reopenedOnTerminal = true
      handle.reopen()
    }
  })
  try {
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    assert.match(fetchCtrl.calls[0].url, /^api\/bot\/session\?id=b1&max=20$/)

    // Deliver split CRLF frame, then `event: end` -> cancels underlying reader.
    fetchCtrl.latest().pushRaw('event: frame\r\ndata: {"type":"snap')
    await tick()
    fetchCtrl.latest().pushRaw('shot","cursor":1,"records":[]}\r\n\r\n')
    await tick()
    await tick()
    assert.equal(events[0][0], 'frame')
    assert.equal(events[0][1].type, 'snapshot')
    cursor = 7

    // Non-terminal SSE error followed by stream close must NOT reset backoff to 500ms on next drop.
    const firstStream = fetchCtrl.latest()
    firstStream.push('end', {})
    await tick()
    await tick()
    assert.equal(firstStream.cancelled(), true, 'early return on end must cancel reader')

    // Immediate reopen() moves to attempt 2.
    handle.reopen()
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2)
    assert.match(fetchCtrl.calls[1].url, /after=7/, 'a reconnect carries the cursor held when it starts')

    // Attempt 2: HTTP 200 SSE returns non-terminal `bot/internal` error without any `frame`, then closes -> backoff 500ms.
    recordedTimers.length = 0
    fetchCtrl.latest().push('error', { code: 'bot/internal', message: 'boom' })
    fetchCtrl.latest().close()
    await tick()
    await tick()
    assert.equal(recordedTimers[0], 500)

    // Wait for backoff to trigger attempt 3 -> another `bot/internal` without frame must back off to 1000ms (not reset to 500ms!).
    await new Promise(resolve => setTimeout(resolve, 540))
    assert.equal(fetchCtrl.calls.length, 3)
    fetchCtrl.latest().push('error', { code: 'bot/internal', message: 'boom again' })
    fetchCtrl.latest().close()
    await tick()
    await tick()
    assert.equal(recordedTimers.at(-1), 1000, 'non-terminal SSE error must keep escalating backoff')

    // Next attempt returns HTTP 400 / terminal bot/not-found; callback calls reopen() synchronously once,
    // which must trigger attempt 5 instead of being swallowed, then attempt 5 stops terminally.
    let terminalCount = 0
    fetchCtrl.setImpl(async () => {
      terminalCount += 1
      return { ok: false, status: 404, json: async () => ({ error: { code: 'bot/not-found', message: 'gone' } }) }
    })
    handle.reopen()
    await tick()
    await tick()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(terminalCount, 2, 'reopen() inside terminal error callback must restart once, then stay stopped')
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})


for (const [field, value] of [['sessionId', 'b2'], ['parent', 'other-parent'], ['mode', 'side'], ['enabled', false], ['feed', { on: () => () => {} }]]) {
  test(`useSessionFollow hides the previous transcript in the first render after ${field} changes`, () => {
    let view
    let deliver
    const openFollow = (_options, onEvent) => {
      deliver = onEvent
      return { close() {}, reopen() {} }
    }
    const Probe = props => {
      view = useSessionFollow({ ...props, openFollow })
      return null
    }
    const props = { sessionId: 'b1', parent: 'parent', mode: 'subagent', enabled: true }
    const inst = mount(Probe, props)
    try {
      inst.render()
      deliver('frame', {
        type: 'snapshot', header: { id: 'b1' }, cursor: 1, hasMore: false,
        records: [{ type: 'event', event: {
          type: 'assistant/message', seq: 1, time: 100,
          data: { turn: 1, message: { content: [{ type: 'text', text: 'Previous conversation' }] } },
        } }], assistantStream: { revision: 0 },
      })
      inst.render()
      assert.equal(view.log.events.length, 1)
      const previousStream = deliver
      const next = { ...props, [field]: value }
      inst.render(next)
      assert.equal(view.log.events.length, 0, 'the new conversation must never receive the previous conversation facts')
      assert.equal(view.loading, field !== 'enabled')
      assert.deepEqual(plain(view.thinkingAt), {})
      if (next.enabled) assert.notEqual(deliver, previousStream, 'the new source needs its own stream')
      previousStream('frame', { type: 'snapshot', header: { id: 'b1' }, cursor: 2, records: [] })
      inst.render(next)
      assert.equal(view.log.header, null, 'late events cannot replace the new view')
    } finally {
      inst.unmount()
    }
  })
}

test('useSessionFollow resyncs once without the stale cursor and replaces rows with fresh history', async () => {
  fetchCtrl.reset()
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    const staleEvent = { type: 'user/message', seq: 10, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'stale row' }] } }
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [{ type: 'event', event: staleEvent }], assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(view.log.cursor, 10)
    assert.equal(view.historyReloaded, false)

    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'history no longer reaches cursor' })
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2, 'stale triggers exactly one intentional resync')
    assert.equal(fetchCtrl.calls[1].url.includes('after='), false, 'resync never reuses the stale cursor')
    assert.equal(view.terminalError, null)

    // If even the no-cursor resync is refused as stale, it becomes terminal instead of looping.
    const before = fetchCtrl.calls.length
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'still stale' })
    await tick()
    await tick()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(fetchCtrl.calls.length, before, 'a repeated stale during resync does not loop')
    inst.render()
    assert.equal(view.terminalError?.code, 'bot/stale')

    // A later manual retry still resyncs without a cursor; the fresh opening replaces rows.
    view.retry()
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, before + 1)
    assert.equal(fetchCtrl.calls.at(-1).url.includes('after='), false)
    const freshEvents = [3, 4, 5].map(seq => ({ type: 'assistant/message', seq, time: seq, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: `fresh ${seq}` }] } } }))
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: true,
      records: freshEvents.map(event => ({ type: 'event', event })), assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(view.log.cursor, 5)
    assert.deepEqual(plain(view.log.events.map(event => event.seq)), [3, 4, 5])
    assert.equal(view.historyReloaded, true)
    assert.equal(view.terminalError, null)
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow preserves already-loaded earlier pages on bot/stale and fills only the gap', async () => {
  fetchCtrl.reset()
  const pageCalls = []
  const origCall = sandbox.__testCall
  const msg = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 10, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })
  sandbox.__testCall = async (name, body) => {
    pageCalls.push([name, body])
    if (name === 'session-page' && body.beforeSeq === 6) {
      return { records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `earlier ${seq}`) })), hasMore: false }
    }
    if (name === 'session-page' && body.beforeSeq === 13) {
      return { records: [11, 12].map(seq => ({ type: 'event', event: msg(seq, `gap ${seq}`) })), hasMore: true }
    }
    return { records: [], hasMore: false }
  }
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    // Initial snapshot loads 6..10 with hasMore: true.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [6, 7, 8, 9, 10].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    // User scrolls up and loads earlier page 1..5 (hasMore becomes false).
    await view.loadEarlier(null)
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    assert.equal(view.log.hasMore, false)

    // bot/stale arrives -> reopens without cursor -> fresh snapshot starts at 13..15 (gap 11..12).
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale cursor' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 15, hasMore: true,
      records: [13, 14, 15].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    // A live event 16 arrives right after the snapshot while gap fill is settling.
    fetchCtrl.latest().push('frame', { type: 'event', event: msg(16, 'live 16') })
    await tick()
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    assert.equal(view.log.hasMore, false, 'earlier loaded page boundary (hasMore: false) is preserved')
    assert.equal(view.historyReloaded, false, 'gap fill preserves history without marking full reload')
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow falls back cleanly when bot/stale gap fill fails and ignores stale gap fills after superseding snapshot', async () => {
  fetchCtrl.reset()
  const origCall = sandbox.__testCall
  const msg = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 10, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })

  // Part 1: fillGap failure falls back to opening events + historyReloaded: true (never leaves a silent middle hole).
  sandbox.__testCall = async (name) => {
    if (name === 'session-page') throw new Error('network failed')
    return { records: [], hasMore: false }
  }
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: false,
      records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 12, hasMore: true,
      records: [10, 11, 12].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [10, 11, 12], 'failed gap fill must drop unreachable prefix instead of leaving a permanent middle hole')
    assert.equal(view.log.hasMore, true, 'failed gap fill restores snapshot hasMore so Load earlier works')
    assert.equal(view.historyReloaded, true, 'failed gap fill surfaces historyReloaded banner')
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }

  // Part 2: superseding snapshot/rewind arriving while fillGap is in flight cancels the old gap fill.
  let resolveGap
  sandbox.__testCall = (name) => {
    if (name === 'session-page') {
      return new Promise((resolve) => { resolveGap = resolve })
    }
    return Promise.resolve({ records: [], hasMore: false })
  }
  const inst2 = mount(Probe, {})
  try {
    inst2.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: false,
      records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 12, hasMore: true,
      records: [10, 11, 12].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    assert.equal(typeof resolveGap, 'function', 'fillGap should be in flight')

    // Superseding rewind snapshot arrives while fillGap is still pending.
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'rewound' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 4, hasMore: false,
      records: [2, 3, 4].map(seq => ({ type: 'event', event: msg(seq, `rewind ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()

    // Old fillGap now resolves with outdated gap events 6..9 -> must be ignored!
    resolveGap({ records: [6, 7, 8, 9].map(seq => ({ type: 'event', event: msg(seq, `stale-gap ${seq}`) })), hasMore: false })
    await tick()
    await tick()
    inst2.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [2, 3, 4], 'stale in-flight fillGap must not splice outdated events into superseding snapshot')
    assert.equal(view.log.cursor, 4)
  } finally {
    sandbox.__testCall = origCall
    inst2.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow in read-only mode ignores hello { resumed: true }, reopens on hello { resumed: false } and catalog updatedAt change', async () => {
  fetchCtrl.reset()
  const listeners = new Set()
  const feed = { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
  const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
  let view
  const Probe = ({ updatedAt }) => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, feed, readOnly: true, readOnlyUpdatedAt: updatedAt })
    return null
  }
  const inst = mount(Probe, { updatedAt: 100 })
  try {
    inst.render({ updatedAt: 100 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    emit('hello', { revision: 1, feedSeq: 1, resumed: true })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1, 'resumed hello must not reopen read-only session follow')
    // Same updatedAt keeps it idle.
    inst.render({ updatedAt: 100 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1, 'unchanged updatedAt must not reopen read-only session follow')
    // Advancing catalog updatedAt (same DM segment updated in writer process) reopens to pick up new messages.
    inst.render({ updatedAt: 200 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 2, 'advancing readOnlyUpdatedAt reopens read-only session follow')
    emit('hello', { revision: 1, feedSeq: 1, resumed: false })
    await tick()
    assert.equal(fetchCtrl.calls.length, 3, 'unresumed hello reopens read-only session follow')
    void view
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('openSessionFollow stops reconnecting and surfaces a terminal error when a single SSE frame exceeds the buffer limit', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let cancelled = false
  fetchCtrl.setImpl(async () => ({
    ok: true,
    body: {
      getReader: () => {
        let sent = false
        return {
          async read() {
            if (!sent) {
              sent = true
              return { value: new TextEncoder().encode('data: ' + 'x'.repeat(8 * 1024 * 1024 + 64)), done: false }
            }
            return { value: undefined, done: true }
          },
          async cancel() { cancelled = true },
        }
      },
    },
  }))
  const handle = openSessionFollow({ sessionId: 'b1', openingTimeoutMs: 5000 }, (event, data) => events.push([event, data]))
  try {
    await tick()
    await tick()
    assert.equal(cancelled, true)
    assert.deepEqual(recordedTimers, [5000], 'oversized session SSE frame must not schedule a retry')
    assert.equal(events.some(([ev, data]) => ev === 'error' && data?.code === 'bot/stream-overflow'), true)
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})

test('message jump pages the active DM until it mounts the hit, exhausts history, stalls, or fails', async () => {
  const previousCall = sandbox.__testCall
  const bot = { id: 'b1', name: 'Chief', color: 'blue', parts: [] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const event = (seq, type, data) => ({ type: 'event', event: { seq, type, time: seq, data } })
  const prompt = event(7, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier target' }] })
  const other = seq => event(seq, 'step/end', {})
  const target = { sessionId: 'b1', turn: 2, snippet: 'Earlier target' }
  const pages = {
    found: [{ records: [other(8), other(9)], hasMore: true }, { records: [event(6, 'turn/start', { turn: 2 }), prompt], hasMore: true }],
    exhausted: [{ records: [other(9)], hasMore: false }],
    stalled: [{ records: [other(7)], hasMore: true }],
    failed: [new Error('page failed')],
  }

  for (const [scenario, replies] of Object.entries(pages)) {
    fetchCtrl.reset()
    const calls = []
    const scrolled = []
    const highlighted = []
    const listeners = new Map()
    let resize
    let rowTop = 175
    const column = {}
    const uiState = { messageJump: target }
    const row = {
      textContent: 'Earlier target',
      getAttribute: () => 'b1',
      closest: () => column,
      getBoundingClientRect: () => ({ top: rowTop, height: 50 }),
      scrollIntoView: options => scrolled.push(options.block),
      classList: { add: value => highlighted.push(value), remove() {} },
    }
    sandbox.ResizeObserver = class {
      constructor(update) { this.update = update; this.observed = new Set() }
      observe(node) {
        this.observed.add(node)
        if (node === row) resize = this.update
        if (this.observed.size === 3) assert.deepEqual(this.observed, new Set([column, row, field]))
      }
      disconnect() { if (resize === this.update) resize = undefined }
    }
    const { addEventListener, removeEventListener } = field
    Object.assign(field, {
      ownerDocument: sandbox.document,
      getBoundingClientRect: () => ({ top: 0 }),
      addEventListener: (event, listener) => listeners.set(event, listener),
      removeEventListener: event => listeners.delete(event),
    })
    field.querySelectorAll = () => []
    sandbox.__testCall = async (name, body) => {
      assert.equal(name, 'session-page')
      calls.push(body.beforeSeq)
      const reply = replies[calls.length - 1]
      if (reply instanceof Error) throw reply
      if (reply.records.includes(prompt)) field.querySelectorAll = () => [row]
      return reply
    }
    const team = {
      actions: {
        canReferenceChat: () => false,
        speech: () => undefined,
        finishMessageJump: jump => { assert.equal(jump, target); uiState.messageJump = null },
      },
      hooks: {
        useRoster: select => select(roster),
        useUi: select => select(uiState),
        useCards: select => select({}),
        useTurnClock: select => select({}),
        useSessionStatus: select => select(new Map()),
      },
    }
    const inst = mount(Chat, { sessionId: 'b1', team })
    try {
      inst.render()
      await tick()
      fetchCtrl.latest().push('frame', {
        type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [other(10)],
      })
      await tick()
      let tree
      let mountedHit = false
      for (let i = 0; i < 7; i += 1) {
        tree = inst.render()
        if (scenario === 'found' && !mountedHit && all(tree, node => node.props?.['data-bt-message-turn'] === 2).length > 0) {
          mountedHit = true
          assert.equal(uiState.messageJump, target, 'the target remains active during the final page commit')
          assert.deepEqual(scrolled, [], 'centering waits until after the new history lays out')
          await tick()
        }
        await tick()
      }
      assert.deepEqual(calls, scenario === 'found' ? [10, 8] : [10], scenario)
      assert.equal(uiState.messageJump, null, scenario)
      assert.deepEqual(scrolled, scenario === 'found' ? ['center'] : [], scenario)
      assert.deepEqual(highlighted, scenario === 'found' ? ['bt-message-jump'] : [], scenario)
      if (scenario === 'found') {
        assert.equal(all(tree, node => node.props?.['data-bt-message-turn'] === 2).length, 1)
        resize()
        assert.deepEqual(scrolled, ['center'], 'stable layout does not scroll again')
        rowTop = 55
        resize()
        assert.deepEqual(scrolled, ['center', 'center'], 'recenter after the laid-out rows shrink')
        assert.deepEqual(highlighted, ['bt-message-jump'], 'do not restart the highlight')
        listeners.get('wheel')()
        assert.equal(resize, undefined, 'user scroll input releases the target')
      } else {
        assert.equal(resize, undefined, 'do not observe missing hits')
      }
    } finally {
      inst.unmount()
      sandbox.__testCall = previousCall
      delete sandbox.ResizeObserver
      delete field.querySelectorAll
      delete field.ownerDocument
      delete field.getBoundingClientRect
      Object.assign(field, { addEventListener, removeEventListener })
    }
  }
})

test('an exact DM source jump lets a stale transcript catch up and falls back to the source trace', async () => {
  fetchCtrl.reset()
  const previousCall = sandbox.__testCall
  const previousTimeout = sandbox.setTimeout
  const bot = { id: 'b1', name: 'Chief', parts: [] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const target = { sessionId: 'b1', seq: 11, messageId: 'event:11' }
  const uiState = { messageJump: target }
  const highlighted = []
  const notices = []
  const traces = []
  const pageCalls = []
  let expire
  sandbox.setTimeout = (fn, ms, ...args) => {
    if (ms === 3000) {
      expire = fn
      return undefined
    }
    return previousTimeout(fn, ms, ...args)
  }
  sandbox.__testCall = async name => {
    if (name === 'session-page') pageCalls.push(name)
    return { records: [], hasMore: false }
  }
  const team = {
    actions: {
      canReferenceChat: () => false,
      speech: () => undefined,
      notice: message => notices.push(message),
      openSessionTrace: (id, { seq }) => traces.push([id, seq]),
      finishMessageJump: () => { uiState.messageJump = null },
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select(uiState),
      useCards: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
  }
  const inst = mount(Chat, { sessionId: 'b1', team })
  field.querySelectorAll = selector => {
    const attr = selector.slice(1, -1)
    return all(inst.tree, node => node.props?.[attr] !== undefined).map(({ props }) => ({
      getAttribute: name => props[name],
      scrollIntoView() {},
      classList: { add: () => highlighted.push(props['data-bt-message-id']), remove() {} },
    }))
  }
  try {
    inst.render()
    await tick()
    const stream = fetchCtrl.latest()
    stream.push('frame', { type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [
      { type: 'event', event: { seq: 10, type: 'turn/start', time: 10, data: { turn: 2 } } },
    ] })
    await tick()
    inst.render()
    assert.equal(uiState.messageJump, target)
    assert.deepEqual(pageCalls, [])
    assert.deepEqual(notices, [])
    assert.deepEqual(traces, [])

    stream.push('frame', { type: 'event', event: { seq: 11, type: 'assistant/message', time: 11, data: {
      turn: 2, message: { content: [{ type: 'text', text: 'The newly available result' }] },
    } } })
    await tick()
    inst.render()
    await tick()
    await tick()
    assert.equal(uiState.messageJump, null)
    assert.deepEqual(highlighted, ['event:11'])
    assert.deepEqual(notices, [])
    assert.deepEqual(traces, [])

    uiState.messageJump = { sessionId: 'b1', seq: 12, messageId: 'event:12' }
    expire = undefined
    inst.render()
    assert.equal(typeof expire, 'function')
    expire()
    inst.render()
    assert.equal(uiState.messageJump, null)
    assert.deepEqual(notices, [])
    assert.deepEqual(traces, [['b1', 12]])
    assert.deepEqual(pageCalls, [])
  } finally {
    inst.unmount()
    sandbox.__testCall = previousCall
    sandbox.setTimeout = previousTimeout
    delete field.querySelectorAll
  }
})

test('a synthetic DM jump pages past a mounted duplicate to the intended reply', async () => {
  const previousCall = sandbox.__testCall
  const bot = { id: 'b1', name: 'Chief', parts: [] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const reply = seq => ({
    type: 'event',
    event: { seq, type: 'assistant/message', time: seq, data: { turn: seq, message: { content: [{ type: 'text', text: 'Done' }] } } },
  })
  for (const [messageId, earlier, expected] of [
    [undefined, reply(9), []],
    ['event:9', reply(9), [9]],
    [undefined, { type: 'event', event: { seq: 9, type: 'step/end', time: 9, data: {} } }, [10]],
    [undefined, new Error('page failed'), []],
  ]) {
    fetchCtrl.reset()
    const target = { sessionId: 'b1', turn: 20, snippet: 'Done', role: 'response', synthetic: true, messageId }
    const uiState = { messageJump: target }
    const calls = []
    const highlighted = []
    field.querySelectorAll = selector => {
      const attr = selector.slice(1, -1)
      return all(inst.tree, node => node.props?.[attr] !== undefined).map(({ props }) => ({
        textContent: 'Done',
        getAttribute: name => props[name],
        scrollIntoView() {},
        classList: { add: () => highlighted.push(props['data-bt-message-turn']), remove() {} },
      }))
    }
    sandbox.__testCall = async (name, body) => {
      assert.equal(name, 'session-page')
      calls.push(body.beforeSeq)
      if (earlier instanceof Error) throw earlier
      return { records: [earlier], hasMore: false }
    }
    const team = {
      actions: {
        canReferenceChat: () => false,
        speech: () => undefined,
        finishMessageJump: () => { uiState.messageJump = null },
      },
      hooks: {
        useRoster: select => select(roster),
        useUi: select => select(uiState),
        useCards: select => select({}),
        useTurnClock: select => select({}),
        useSessionStatus: select => select(new Map()),
      },
    }
    const inst = mount(Chat, { sessionId: 'b1', team })
    try {
      inst.render()
      await tick()
      fetchCtrl.latest().push('frame', { type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [reply(10)] })
      await tick()
      for (let i = 0; i < 6 && uiState.messageJump; i += 1) {
        inst.render()
        await tick()
        await tick()
      }
      assert.deepEqual(calls, [10])
      assert.deepEqual(highlighted, expected)
      assert.equal(uiState.messageJump, null)
    } finally {
      inst.unmount()
      sandbox.__testCall = previousCall
      delete field.querySelectorAll
    }
  }
})

test('a DM with a filtered tail automatically crosses an exhausted part into earlier history', async () => {
  fetchCtrl.reset()
  const originalCall = sandbox.__testCall
  const pages = []
  const hiddenEvent = seq => ({ type: 'event', event: { type: 'step/end', seq, time: seq, data: {} } })
  sandbox.__testCall = async (endpoint, { beforeSeq }) => {
    assert.equal(endpoint, 'session-page')
    pages.push(beforeSeq)
    return beforeSeq === 10 ? { records: [hiddenEvent(8), hiddenEvent(9)], hasMore: true } : { records: [], hasMore: false }
  }
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['old-part'] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const team = {
    actions: { earlier: async () => ({ items: [], cursor: null }), canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useCards: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
  }
  const inst = mount(Chat, { sessionId: 'b1', team })
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [hiddenEvent(10)],
    })
    for (let i = 0; i < 3; i += 1) {
      await tick()
      inst.render()
    }
    assert.deepEqual(pages, [10, 8])
    assert.equal(all(inst.render(), node => node.type === 'earlier-parts').length, 1)
  } finally {
    inst.unmount()
    sandbox.__testCall = originalCall
    fetchCtrl.reset()
  }
})

test('Chat DM renders real recorded session, show_view via WidgetCell, legacy reactions, EarlierParts across rollover, pagination, and pending dedup', async () => {
  fetchCtrl.reset()
  const listeners = new Set()
  const liveNotes = []
  const turnTimes = []
  const pageCalls = []
  sandbox.__testCall = async (name, body) => {
    pageCalls.push([name, body])
    return fixture.page
  }

  // `bot.parts` holds ONLY earlier segments (host/channel.js), not current `bot.sessionId`.
  const uiState = { reactions: { 'session-main:1795239010163': { 0: ['👍'] } } }
  const heldState = { 'session-main': { 'view:v1': 1 } }
  const roster = {
    ready: true,
    readOnly: 'The Bot team is open in another dsh',
    prefs: { enterToSend: true, thinking: true },
    bots: [{ id: 'session-main', name: 'Chief', color: 'blue', parts: ['part-0'] }],
    byId: { 'session-main': { id: 'session-main', name: 'Chief', color: 'blue', parts: ['part-0'] } },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {},
      noteLive: (sid, key, value) => liveNotes.push([sid, key, value]),
      noteCards() {},
      noteTurnTime: (sid, turn, key, time) => turnTimes.push([sid, turn, key, time]),
      earlier: async () => ({ items: [], cursor: null }),
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select(uiState),
      useCards: select => select({}),
      useHeldCards: select => select(heldState),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }

  const inst = mount(Chat, { sessionId: 'session-main', team })
  try {
    // Before opening snapshot arrives (`log.header === null`), EarlierParts must NOT mount prematurely.
    const initialTree = inst.render()
    assert.equal(all(initialTree, n => n.type === 'earlier-parts').length, 0, 'EarlierParts must wait for opening snapshot')
    assert.equal(all(initialTree, n => n.type === 'widget-dock' && n.props.hasHeldHook).length, 1, 'WidgetDock must receive useHeldCards')
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)

    // Push the real recorded DSH stream through SSE.
    for (const entry of fixture.live) fetchCtrl.latest().push(entry.event, entry.data)
    await tick()
    await tick()
    let tree = inst.render()
    const rendered = textOf(tree)
    assert.match(rendered, /想想下一步/)
    assert.match(rendered, /目标、约束、下一步/)
    assert.match(rendered, /建议分三步走/)
    // Bot DM mode keeps non-Bot tool calls (such as `list_bots`) out of the chat transcript.
    assert.doesNotMatch(rendered, /list_bots/)
    // Once snapshot landed with `hasMore: false` and `bot.parts` has 1 earlier segment, EarlierParts mounts.
    assert.equal(all(tree, n => n.type === 'earlier-parts').length, 1, 'EarlierParts must mount when bot.parts.length === 1')
    // Canonical key `${sessionId}:msg:${seq}` is emitted alongside legacy `${sessionId}:${time}` for idempotent migration.
    const bubbles = all(tree, n => n.type === 'bubbles')
    assert.equal(bubbles[0].props.msgKey, 'session-main:msg:17')
    assert.ok(bubbles[0].props.legacyMsgKeys.includes('session-main:1795239010163'))
    // Turn timestamps were synced from `log.events` (`turn/start` & `turn/end`).
    assert.ok(turnTimes.some(([, turn, key]) => turn === 1 && key === 'first'))
    assert.ok(turnTimes.some(([, turn, key]) => turn === 2 && key === 'end'))

    // Read-only window: composer is locked AND feed `revision` event triggers reopen() of api/bot/session.
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.disabled, true, 'read-only window disables composer')
    for (const listener of listeners) listener('revision', {})
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2)

    // Snapshot with a gap past seq 34 (`hasMore: true`), historical "继续", a display-only `show_view`,
    // and a settled `user-question-reply`.
    const viewArgs = JSON.stringify({ title: 'Compare', view: { type: 'text', text: 'A vs B' } })
    const qReply = JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user', callId: 'a1', questions: [{ id: 'q1', question: 'Ready?', options: [{ label: 'Yes' }] }], answers: [{ id: 'q1', selected: ['Yes'] }] })
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'session-main', cwd: '/bench/bot/workspace' },
      cursor: 48,
      hasMore: true,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 45, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
        { type: 'event', event: { type: 'tool/call', seq: 46, time: 1010, data: { turn: 4, step: 1, callId: 'v1', name: 'show_view', arguments: viewArgs } } },
        { type: 'event', event: { type: 'tool/result', seq: 47, time: 1011, data: { turn: 4, step: 1, message: { toolCallId: 'v1', content: [{ type: 'text', text: 'shown' }], isError: false } } } },
        { type: 'event', event: { type: 'user/message', seq: 48, time: 1020, data: { source: { kind: 'user-question-reply', callId: 'a1', outcome: 'answered' }, content: [{ type: 'text', text: qReply }] } } },
      ],
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.ok(all(tree, n => n.type === 'widget-cell' && n.props.title === 'Compare' && n.props.heldCards?.['view:v1'] === 1).length === 1, 'show_view renders via WidgetCell with heldCards')
    assert.ok(all(tree, n => n.type === 'answered-reply').length === 1, 'user-question-reply renders via AnsweredReply')

    // Click "Load earlier" -> calls `session-page` with beforeSeq: 45.
    const earlierBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(earlierBtn, 'Load earlier button should appear when hasMore is true')
    earlierBtn.props.onClick()
    await tick()
    await tick()
    assert.deepEqual(plain(pageCalls.find(([endpoint]) => endpoint === 'session-page')), ['session-page', { sessionId: 'session-main', beforeSeq: 45, maxMessages: 40 }])

    // Unlock read-only mode (null), then send "继续" twice -> both stay pending; a gap-reopen user/message must NOT clear pending early.
    roster.readOnly = null
    inst.render()
    const sendText = async (value) => {
      const ta = all(inst.render(), n => n.type === 'textarea')[0]
      ta.props.onChange({ target: { value } })
      const btn = all(inst.render(), n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
      btn.props.onClick()
      await tick()
    }
    const pendingCount = () => all(inst.render(), n => n.props?.['data-pending-claimed'] === '').length
    await sendText('继续')
    await sendText('继续')
    assert.equal(pendingCount(), 2)

    // Out-of-order seq 99 (gap!) triggers reopen without prematurely clearing pending bubbles.
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 99, time: 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 2, 'gap-reopen user/message must not clear optimistic pending bubble')

    // Reopen snapshot delivers seq 48 cleanly, then contiguous 49 & 50 clear one-for-one.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'session-main', cwd: '/bench/bot/workspace' },
      cursor: 48,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 45, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
      ],
    })
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 49, time: 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 1)

    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 50, time: 6000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 0)

    // Streaming text marks session-reply live with growing len (no null flash), then clears on commit.
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a9', revision: 1, turn: 5, step: 1, startedAfterSeq: 50 } })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 2, index: 0, time: 6010, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 3, index: 1, time: 6011, chunk: { type: 'text-delta', index: 0, text: 'streaming now' } } })
    await tick()
    await tick()
    inst.render()
    const replyNotesBefore = liveNotes.filter(([, key]) => key === 'session-reply').map(([, , val]) => val)
    assert.deepEqual(plain(replyNotesBefore.at(-1)), { text: true, len: 'streaming now'.length })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 4, index: 2, time: 6015, chunk: { type: 'text-delta', index: 0, text: ' and more' } } })
    await tick()
    await tick()
    inst.render()
    const replyNotesMid = liveNotes.filter(([, key]) => key === 'session-reply').map(([, , val]) => val)
    assert.deepEqual(plain(replyNotesMid.slice(-2)), [
      { text: true, len: 'streaming now'.length },
      { text: true, len: 'streaming now and more'.length },
    ])
    fetchCtrl.latest().push('frame', { type: 'event', event: { type: 'assistant/message', seq: 51, time: 6020, data: { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'streaming now and more' }] } } } })
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(liveNotes.at(-1)), ['session-main', 'session-reply', null])
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('createTeam wires heldCards store so WidgetDock noteHeldCard updates cleanly without throwing', () => {
  const store = new Map()
  sandbox.localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: key => { store.delete(key) },
  }
  const team = createTeam()
  assert.equal(typeof team.hooks.useHeldCards, 'function')
  assert.equal(typeof team.actions.noteHeldCard, 'function')

  // Focus/pointer interaction on WidgetDock calls noteHeldCard(+1) and release calls (-1).
  team.actions.noteHeldCard('s1', 'view', 'v1', 1)
  const Probe = () => {
    const held = team.hooks.useHeldCards(state => state)
    return react.createElement('div', { held }, JSON.stringify(held))
  }
  const probeMount = mount(Probe, {})
  assert.deepEqual(plain(probeMount.render().props.held), { s1: { '["view","v1"]': 1 } })
  team.actions.noteHeldCard('s1', 'view', 'v1', -1)
  assert.deepEqual(plain(probeMount.render().props.held), { s1: {} })
  assert.equal(typeof team.hooks.useComputer, 'function')
  assert.equal(typeof team.hooks.useBrowserHolds, 'function')
  assert.equal(typeof team.actions.stopChat, 'function')
  assert.equal(typeof team.actions.stageFile, 'function')
  assert.equal(typeof team.actions.stageImage, 'function')
})

test('SessionTranscript routes MoMo bot tools (including inside PTC run_code) via ToolCell and loads user image thumbnails', async () => {
  const imageCalls = []
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'image') {
      imageCalls.push(payload)
      return { mime: 'image/png', data: 'iVBORw0KGgo=' }
    }
    return {}
  }
  const log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      {
        type: 'event',
        event: {
          seq: 1,
          time: 1000,
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'att-img-1', name: 'chart.png', width: 100, height: 80 } },
              { type: 'text', text: 'check this chart' },
            ],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 2,
          time: 1010,
          type: 'tool/call',
          data: { turn: 1, callId: 'ptc-1', name: 'run_code', arguments: '{"code":"ask_user(...)"}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 3,
          time: 1015,
          type: 'tool/ptc-dispatch-start',
          data: { turn: 1, subCallId: 'sub-ask-1', parentCallId: 'ptc-1', rootCallId: 'ptc-1', name: 'ask_user', arguments: '{"question":"Pick one"}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 4,
          time: 1020,
          type: 'tool/ptc-dispatch',
          data: { turn: 1, subCallId: 'sub-ask-1', parentCallId: 'ptc-1', rootCallId: 'ptc-1', name: 'ask_user', isError: false, content: [] },
        },
      },
      {
        type: 'event',
        event: {
          seq: 5,
          time: 1030,
          type: 'tool/result',
          data: { turn: 1, message: { toolCallId: 'ptc-1', isError: false, content: [{ type: 'text', text: 'done' }] } },
        },
      },
    ],
  }).log
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const inst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot: roster.byId.b1,
    roster,
    actions: { openSession() {}, noteTurnTime() {} },
  })
  try {
    inst.render()
    await tick()
    const tree = inst.render()
    assert.deepEqual(plain(imageCalls), [{ sessionId: 'b1', attachmentId: 'att-img-1', preview: true }])
    const imgs = all(tree, n => n.type === 'img' && n.props?.className === 'dsb-uimg')
    assert.equal(imgs.length, 1)
    assert.equal(imgs[0].props.src, 'data:image/png;base64,iVBORw0KGgo=')
    const botCells = all(tree, n => n.type === 'bot-tool-cell' && n.props?.toolName === 'ask_user')
    assert.equal(botCells.length, 1)

    // Lightbox opens via createPortal(..., document.body), registers on shared Escape stack, and closes cleanly.
    portalTargets.length = 0
    const keydownHandlers = new Set()
    sandbox.window.addEventListener = (ev, fn) => { if (ev === 'keydown') keydownHandlers.add(fn) }
    sandbox.window.removeEventListener = (ev, fn) => { if (ev === 'keydown') keydownHandlers.delete(fn) }
    const imgBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-uimg-btn')[0]
    imgBtn.props.onClick()
    await tick()
    const openTree = inst.render()
    assert.equal(all(openTree, n => n.props?.className === 'dsb-lightbox').length, 1)
    assert.equal(portalTargets.includes(sandbox.document.body), true, 'Lightbox must portal to document.body')
    assert.equal(keydownHandlers.size, 1, 'Lightbox registers on shared useEscape stack')
    let prevented = false
    let stopped = false
    for (const fn of [...keydownHandlers]) {
      fn({ key: 'Escape', defaultPrevented: false, preventDefault() { prevented = true }, stopPropagation() { stopped = true } })
    }
    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(all(inst.render(), n => n.props?.className === 'dsb-lightbox').length, 0)
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
    sandbox.window.addEventListener = () => {}
    sandbox.window.removeEventListener = () => {}
  }
})

test('createTeam pull() syncs browserHolds, computerLive, and readOnly transitions across unchanged-revision polls', async () => {
  const store = new Map()
  sandbox.localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: key => { store.delete(key) },
  }
  let pollStep = 0
  let intervalFn = null
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      pollStep += 1
      if (pollStep === 1) {
        return {
          revision: 1,
          liveKey: 'lk-1',
          bots: [],
          rooms: [],
          readOnly: 'Opened in another dsh',
          browserHolds: { b1: { by: 'bot', callId: 'c1', reason: 'login' } },
          computerLive: { active: true },
        }
      }
      // Same revision, unchanged: true -> readOnly clears to null without bumping revision!
      return {
        revision: 1,
        unchanged: true,
        liveKey: 'lk-2',
        readOnly: null,
        browserHolds: {},
        computerLive: { active: false },
      }
    }
    return {}
  }
  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => {
      const holds = team.hooks.useBrowserHolds(s => s)
      const comp = team.hooks.useComputer(s => s)
      const ro = team.hooks.useRoster(s => s.readOnly)
      return react.createElement('div', { holds, comp, ro })
    }
    const probe = mount(Probe, {})
    let rendered = probe.render()
    assert.deepEqual(plain(rendered.props.holds), { b1: { by: 'bot', callId: 'c1', reason: 'login' } })
    assert.deepEqual(plain(rendered.props.comp), { active: true })
    assert.equal(rendered.props.ro, 'Opened in another dsh')

    // Trigger next catch-up poll with unchanged: true -> readOnly must transition to null live.
    intervalFn()
    await tick()
    await tick()
    rendered = probe.render()
    assert.equal(rendered.props.ro, null)
    assert.deepEqual(plain(rendered.props.holds), {})
  } finally {
    stop()
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('DM SessionTranscript projects workspace/changes into ChangesCard wired to actions.openChanges', async () => {
  const opened = []
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-changes' && body.sessionId === 's1' && body.seq === 2) {
      return {
        sessionId: 's1', seq: 2, turn: 1, total: 1, added: 5, deleted: 2,
        files: [{ index: 0, path: 'src/app.js', display: 'src/app.js', added: 5, deleted: 2 }],
      }
    }
    return {}
  }
  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 3,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'workspace/changes', seq: 2, time: 1005, data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, time: 1010, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const rows = buildSessionRows(log, { roster: {}, sessionId: 's1' })
  assert.equal(rows.some(r => r.kind === 'changes' && r.seq === 2 && r.turn === 1), true)

  const inst = mount(SessionTranscript, {
    log,
    sessionId: 's1',
    bot: { id: 'b1', name: 'Chief', sessionId: 's1' },
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions: { openChanges: value => opened.push(value) },
  })
  try {
    inst.render()
    await tick()
    const tree = inst.render()
    const btn = all(tree, n => n.type === 'button' && n.props?.['data-bt-changes'] === '')[0]
    assert.ok(btn, 'DM transcript must render ChangesCard for workspace/changes')
    btn.props.onClick()
    assert.equal(opened.length, 1)
    assert.equal(opened[0].sessionId, 's1')
    assert.equal(opened[0].seq, 2)
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
  }
})

test('createTeam populates useUpdate from host update-check and dsBotApp.updates and wires checkUpdate cleanly', async () => {
  const seenCalls = []
  let unsubscribed = false
  let pushOwnApp = null
  const ownAppCalls = []
  sandbox.dsBotApp = {
    updates: {
      state: async () => ({ phase: 'current', version: '0.3.10' }),
      subscribe: (listener) => {
        pushOwnApp = listener
        return () => { unsubscribed = true }
      },
      check: async () => { ownAppCalls.push('check') },
      install: async () => { ownAppCalls.push('install') },
      open: async () => { ownAppCalls.push('open') },
      download: async () => { ownAppCalls.push('download') },
      setAutoUpdate: async (enabled) => { ownAppCalls.push(['auto', enabled]) },
    },
  }
  sandbox.__testCall = async (endpoint, body) => {
    seenCalls.push([endpoint, body])
    if (endpoint === 'state') {
      return { revision: 1, modelsKey: 'm1', bots: [], rooms: [], prefs: {} }
    }
    if (endpoint === 'update-check') {
      return {
        name: 'ds-bot',
        current: '0.3.10',
        latest: body?.fresh ? '0.3.11' : null,
        available: Boolean(body?.fresh),
        source: 'app',
        repoUrl: 'https://github.com/OneWhitepaper/ds-mono-bot',
        notesUrl: 'https://github.com/OneWhitepaper/ds-mono-bot/releases',
        phase: 'idle',
        dsh: { current: '0.2.2-rc.1', phase: 'idle', available: false },
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => react.createElement('div', { update: team.hooks.useUpdate(s => s) })
    const probe = mount(Probe, {})
    let snap = plain(probe.render().props.update)
    assert.equal(snap.current, '0.3.10', 'About page receives live MoMo bot version from host update-check')
    assert.equal(snap.repoUrl, 'https://github.com/OneWhitepaper/ds-mono-bot')
    assert.equal(snap.dsh?.current, '0.2.2-rc.1')
    assert.deepEqual(snap.ownApp, { phase: 'current', version: '0.3.10' })

    // Live ownApp bridge push updates state without losing host fields.
    pushOwnApp({ phase: 'downloaded', version: '0.3.11' })
    snap = plain(probe.render().props.update)
    assert.equal(snap.current, '0.3.10')
    assert.deepEqual(snap.ownApp, { phase: 'downloaded', version: '0.3.11' })

    // Explicit checkUpdate queries `{ fresh: true }` and preserves ownApp.
    await team.actions.checkUpdate()
    snap = plain(probe.render().props.update)
    assert.equal(snap.latest, '0.3.11')
    assert.equal(snap.available, true)
    assert.deepEqual(snap.ownApp, { phase: 'downloaded', version: '0.3.11' })

    await team.actions.checkOwnApp()
    await team.actions.installOwnApp()
    await team.actions.openOwnApp()
    await team.actions.downloadOwnApp()
    await team.actions.setOwnAppAutoUpdate(false)
    await team.actions.setOwnAppAutoUpdate(true)
    assert.deepEqual(ownAppCalls, ['check', 'install', 'open', 'download', ['auto', false], ['auto', true]])
    assert.equal(seenCalls.some(([ep, body]) => ep === 'update-check' && body?.fresh === false), true)
    assert.equal(seenCalls.some(([ep, body]) => ep === 'update-check' && body?.fresh === true), true)
    probe.unmount()
  } finally {
    stop()
    delete sandbox.dsBotApp
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
  assert.equal(unsubscribed, true, 'stopping team unsubscribes from dsBotApp.updates')
})

test('createTeam propagates live api/apiVia on unchanged revision, wires browserImport.openPermission, and SessionTranscript attributes API messages', async () => {
  let stateCalls = 0
  let permissionOpened = 0
  let intervalFn = null
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.dsBotApp = {
    browser: {
      acquire: async () => 'lease-1',
      release: async () => {},
      forget: async () => {},
      onOpenRequested: () => () => {},
      importSources: async () => [],
      importPick: async () => ({ canceled: true }),
      importOpenPermission: async () => { permissionOpened += 1; return { opened: true } },
      importLive: async () => ({ canceled: true }),
      importApply: async () => ({}),
      importCancel: async () => {},
    },
  }
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 3,
          modelsKey: 'm1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
          rooms: [],
          prefs: {},
          api: { enabled: false, tokens: [] },
          apiVia: {},
        }
      }
      return {
        unchanged: true,
        revision: 3,
        modelsKey: 'm1',
        api: { enabled: true, tokens: [{ keyId: 'k1', name: 'CI Runner' }] },
        apiVia: { b1: { 2: 'Deploy Bot' } },
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => react.createElement('div', { roster: team.hooks.useRoster(s => s) })
    const probe = mount(Probe, {})
    assert.equal(plain(probe.render().props.roster).api?.enabled, false)

    // Triggering a catch-up poll with unchanged revision must propagate updated api and apiVia.
    assert.equal(typeof intervalFn, 'function')
    intervalFn()
    await tick()
    await tick()
    const updated = plain(probe.render().props.roster)
    assert.equal(updated.api?.enabled, true, 'live api changes propagate on unchanged revision')
    assert.equal(updated.api?.tokens?.[0]?.name, 'CI Runner')
    assert.deepEqual(updated.apiVia, { b1: { 2: 'Deploy Bot' } }, 'live apiVia changes propagate on unchanged revision')

    // browserImport.openPermission is wired from dsBotApp.browser.importOpenPermission.
    assert.equal(typeof team.actions.browserImport?.openPermission, 'function')
    await team.actions.browserImport.openPermission()
    assert.equal(permissionOpened, 1)

    // SessionTranscript resolves both rpcId token name via roster.api and roster.apiVia override.
    const snapshot = {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 2,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 1_700_000_000_000, data: { source: { kind: 'user', rpcId: 'api:k1' }, content: [{ type: 'text', text: 'From token lookup' }] } } },
        { type: 'event', event: { type: 'user/message', seq: 2, time: 1_700_000_001_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'From apiVia map' }] } } },
      ],
    }
    const { log } = applyFrame(emptyLog(), snapshot)
    const rows = buildSessionRows(log, { roster: updated, sessionId: 'b1' })
    assert.equal(rows[0]?.via, 'api:CI Runner')
    assert.equal(rows[1]?.via, 'api:Deploy Bot')
    probe.unmount()
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    delete sandbox.dsBotApp
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('retry and failure Inspect buttons point to their recorded turn and event', () => {
  const { log } = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 'inspect-session' }, cursor: 3, hasMore: false,
    records: [
      { event: { type: 'turn/start', seq: 1, data: { turn: 2 } } },
      { event: { type: 'llm/retry', seq: 2, data: { turn: 2, retry: 1 } } },
      { event: { type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } } },
    ],
  })
  const opened = []
  const instance = mount(SessionTranscript, { log, sessionId: 'inspect-session', classic: true,
    roster: { bots: [], rooms: [], byId: {}, roomsById: {} },
    actions: { openSessionTrace: (...args) => opened.push(args) },
  })
  try {
    const tree = instance.render()
    assert.match(textOf(tree), /Retry (scheduled|cancelled)/)
    const inspect = all(tree, node => node.type === 'button' && textOf(node) === 'Inspect')
    assert.equal(inspect.length, 2)
    for (const button of inspect) button.props.onClick()
    assert.deepEqual(plain(opened), [['inspect-session', { turn: 2, seq: 2 }], ['inspect-session', { turn: 2, seq: 3 }]])
  } finally { instance.unmount() }
})

const hasClass = (node, name) => String(node?.props?.className ?? '').split(/\s+/).includes(name)

function agentReplyLog(events, sessionId = 'agent-native-reply') {
  return applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: sessionId, cwd: '/repo' }, cursor: events.length, hasMore: false,
    records: events.map((event, index) => ({
      type: 'event', event: { seq: index + 1, time: 1_700_000_000_000 + index * 1000, ...event },
    })),
  }).log
}

const agentReplyRoster = { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: { thinking: true } }

test('file sources follow successful tool results onto the completed assistant answer', () => {
  const text = value => [{ type: 'text', text: value }]
  const assistant = (turn, step, value) => ({
    type: 'assistant/message', data: { turn, step, message: { content: text(value) } },
  })
  const call = (id, name, args) => ({ type: 'tool/call', data: { turn: 1, step: 1, callId: id, name, arguments: args } })
  const result = (id, value, meta, isError = false) => ({
    type: 'tool/result',
    data: { turn: 1, step: 1, meta, message: { toolCallId: id, content: text(value), isError } },
  })
  const end = turn => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  const library = { kind: 'momo-library-source', folderName: 'MD documents', path: 'guide.md' }
  const log = agentReplyLog([
    { type: 'turn/start', data: { turn: 1 } },
    assistant(1, 1, 'I will open the sources.'),
    call('work', 'list_directory', { path: '/repo/outputs' }),
    result('work', 'report.md', { path: '/repo/outputs' }),
    call('legacy', 'read_shared_library', { path: 'guide.md' }),
    result('legacy', JSON.stringify({ folderId: 'library-a', folderName: 'MD documents', path: 'guide.md', text: 'Guide' })),
    { type: 'tool/ptc-dispatch', data: { name: 'read_shared_library', subCallId: 'repeat', isError: false, content: text('Guide'), meta: library } },
    call('denied', 'read_shared_library', { path: 'private.txt' }),
    result('denied', 'Denied', { ...library, path: 'private.txt' }, true),
    call('other', 'read', { path: '/outside/other.md' }),
    result('other', 'Other', { path: '/outside/other.md' }),
    call('shell', 'bash', { command: 'cat outputs/report.md' }),
    result('shell', JSON.stringify({ folderId: 'library-a', folderName: 'MD documents', path: 'spoof.md', text: 'Spoof' }), library),
    assistant(1, 2, 'Here is the answer.'),
    end(1),
    { type: 'turn/start', data: { turn: 2 } },
    assistant(2, 1, 'A new answer.'),
    end(2),
  ])
  const expected = [
    { kind: 'workspace', path: 'outputs' },
    { kind: 'library', folderName: 'MD documents', path: 'guide.md' },
  ]
  for (const agentCommands of [false, true]) {
    const rows = buildSessionRows(log, { agentCommands }).filter(row => row.kind === 'assistant')
    assert.deepEqual(plain(rows.map(row => row.fileSources ?? null)), [null, expected, null])
  }
  const view = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const replies = all(view.render(), node => hasClass(node, 'dsb-dsh-asst'))
    const sources = all(replies[1], node => Boolean(node.props?.['data-file-source']))
    assert.deepEqual(sources.map(textOf), ['Working folder / outputs', 'Reference library / MD documents / guide.md'])
    assert.equal(all(replies[0], node => hasClass(node, 'bt-file-sources')).length, 0)
    assert.equal(all(replies[2], node => hasClass(node, 'bt-file-sources')).length, 0)
  } finally { view.unmount() }
})

test('Agent folds completed work and its commentary while keeping the answer and turn-tail controls visible', () => {
  const log = agentReplyLog([
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect the folder and summarize.' }] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'developer/message', data: { turn: 1, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Context body available for inspection.' }] } } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'Check the folder first.' }, { type: 'text', text: 'I will inspect the folder.' }] } } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'read-folder', name: 'list_directory', arguments: '{"path":"."}' } },
    { type: 'tool/result', data: { turn: 1, step: 1, callId: 'read-folder', message: { toolCallId: 'read-folder', content: [{ type: 'text', text: 'app/ ds-bot/' }], isError: false } } },
    { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'The repository contains app/ and ds-bot/.' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const registry = createSlotRegistry()
  const tailRows = []
  registry.register({ name: CHAT_NODE_SLOT, key: 'turn-tail' }, ({ row }) => {
    tailRows.push(row)
    return react.createElement('button', { className: 'native-tail-control' }, 'Review task result')
  })
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {}, registry,
  })
  try {
    let tree = instance.render()
    const processes = all(tree, n => hasClass(n, 'dsb-agent-process'))
    assert.ok(processes.length > 0, 'recorded process gets an inspectable native disclosure')
    const toggles = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))
    assert.ok(toggles.length > 0)
    assert.ok(toggles.every(n => n.props['aria-expanded'] === false), 'successful process is folded by default')
    const replies = all(tree, n => hasClass(n, 'dsb-dsh-asst'))
    assert.equal(replies.length, 2, 'both text-bearing assistant steps remain mounted once')
    assert.match(textOf(replies[0]), /I will inspect the folder\./)
    assert.match(textOf(replies[1]), /The repository contains app\/ and ds-bot\/\./)
    for (const process of processes) {
      assert.doesNotMatch(textOf(process), /The repository contains app\/ and ds-bot\/\./, 'the final answer is outside the disclosure')
      assert.equal(all(process, n => hasClass(n, 'native-tail-control')).length, 0, 'task and learning actions stay at their original turn tail')
    }
    assert.match(textOf(all(tree, n => hasClass(n, 'dsb-agent-work-items'))[0]), /I will inspect the folder\./)
    assert.equal(all(tree, n => hasClass(n, 'native-tail-control')).length, 1)
    assert.equal(tailRows[0].turnInfo.end.data.reason.kind, 'completed')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 0)
    toggles[0].props.onClick()
    tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0].props['aria-expanded'], true, 'completed process can be inspected without hiding the reply')
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 2)
  } finally { instance.unmount() }
})

test('Agent shows reply actions only once the turn ends and only below the final answer', async () => {
  const previousCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => endpoint === 'engine-feedback-list'
    ? { available: true, items: [{ messageId: 'final-answer', rating: 'positive', version: 1 }] }
    : previousCall(endpoint, body)
  const message = (turn, step, id, text) => ({
    type: 'assistant/message', data: { turn, step, message: { id, content: [{ type: 'text', text }] } },
  })
  const earlierReply = 'The previous answer.'
  const progress = 'I will inspect the project.'
  const moreProgress = 'I found the relevant files.'
  const finalAnswer = 'The project has two applications.'
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    message(1, 1, 'earlier-answer', earlierReply),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'What is in this project?' }] } },
    message(2, 1, 'first-progress', progress),
    { type: 'tool/call', data: { turn: 2, step: 1, callId: 'inspect', name: 'read_file', arguments: '{"path":"README.md"}' } },
    { type: 'tool/result', data: { turn: 2, step: 1, callId: 'inspect', message: { toolCallId: 'inspect', content: [{ type: 'text', text: 'Read the project.' }], isError: false } } },
    message(2, 2, 'second-progress', moreProgress),
  ]
  let log = agentReplyLog(events)
  const forks = []
  const props = {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: true,
    roster: { ...agentReplyRoster, prefs: { deepseekServices: { tts: 'deepseek' } } },
    actions: {
      synthesizeSpeech: () => assert.fail('showing reply actions should not start playback'),
      forkSession: async (...args) => { forks.push(args) },
    },
  }
  const instance = mount(SessionTranscript, props)
  const controls = (tree) => plain(all(tree, node => hasClass(node, 'dsb-dsh-asst')).map(reply => [
    textOf(all(reply, node => hasClass(node, 'dsb-dsh-asst-body'))[0]),
    all(all(reply, node => hasClass(node, 'dsb-dsh-asst-actions')), node => node.type === 'button' && node.props.role !== 'menuitem')
      .map(node => node.props['aria-label']),
  ]))
  const append = (event) => {
    const result = applyFrame(log, { type: 'event', event: { seq: log.cursor + 1, time: 1_700_000_010_000, ...event } })
    assert.equal(result.reopen, false)
    log = result.log
  }
  const forkReplyAt = async (reply) => {
    const more = all(reply, node => node.props?.['aria-label'] === 'Message actions')[0]
    assert.ok(more)
    more.props.ref.current = {
      focus() {},
      getBoundingClientRect: () => ({ left: 300, right: 328, top: 100, bottom: 128, width: 28 }),
    }
    more.props.onClick()
    instance.render()
    const menus = all(instance.render(), node => node.props?.role === 'menu' && node.props['data-leaving'] === undefined)
    const item = all(menus, node => node.props?.role === 'menuitem' && textOf(node) === 'Branch into a new conversation')[0]
    assert.ok(item)
    await item.props.onClick()
  }
  const earlier = [earlierReply, ['Copy', 'Read aloud', 'Good response', 'Poor response', 'Message actions']]
  try {
    instance.render()
    await tick()
    assert.deepEqual(controls(instance.render()), [earlier, [progress, []], [moreProgress, []]],
      'durable progress steps remain available without their own actions while the turn runs')
    const earlierAnswer = all(instance.render(), node => hasClass(node, 'dsb-dsh-asst'))[0]
    await forkReplyAt(earlierAnswer)
    assert.deepEqual(plain(forks), [['agent-native-reply', { atSeq: 3, settledAtReply: true }]])

    append(message(2, 3, 'final-answer', finalAnswer))
    assert.deepEqual(controls(instance.render({ ...props, log })), [earlier, [progress, []], [moreProgress, []], [finalAnswer, []]],
      'the final assistant message is durable before the turn itself ends')

    append({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    assert.deepEqual(controls(instance.render({ ...props, log })), [
      earlier, [progress, []], [moreProgress, []], [finalAnswer, ['Copy', 'Read aloud', 'Remove positive feedback', 'Poor response', 'Message actions']],
    ], 'the durable end enables only the final answer controls, with feedback from its own message ID')
    await forkReplyAt(all(instance.render(), node => hasClass(node, 'dsb-dsh-asst')).at(-1))
    assert.deepEqual(plain(forks.at(-1)), ['agent-native-reply', { atSeq: log.cursor, settledAtReply: true }])
  } finally {
    instance.unmount()
    sandbox.__testCall = previousCall
  }
})

test('sent Agent messages retain Copy without exposing a historical edit via fork or prompt', () => {
  const log = agentReplyLog([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Original prompt' }] } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, roster: agentReplyRoster,
    actions: {
      forkSession: () => assert.fail('a sent user message must not create another chat'),
      send: () => assert.fail('a sent user message must not append a replacement prompt'),
    },
  })
  try {
    const userActions = all(instance.render(), node => hasClass(node, 'dsb-dsh-user-actions'))[0]
    assert.ok(userActions)
    const buttons = all(userActions, node => node.type === 'button')
    assert.deepEqual(plain(buttons.map(button => button.props['aria-label'])), ['Copy'])
    assert.equal(all(userActions, node => node.type === 'textarea').length, 0)
  } finally {
    instance.unmount()
  }
})

test('Agent resends a sent prompt from its original bubble and retries an uncertain edit once', async () => {
  const log = agentReplyLog([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [
      { type: 'text', text: 'Original prompt' },
      { type: 'file', attachment: { attachmentId: 'file-1', name: 'requirements.md' } },
    ] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const edits = []
  let rejectEdit
  let acceptEdit
  const previousCrypto = sandbox.crypto
  let uuids = 0
  let selection
  field.value = 'Original prompt'
  field.setSelectionRange = (start, end) => { selection = [start, end] }
  sandbox.crypto = { randomUUID: () => `request-${++uuids}` }
  const props = {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true,
    roster: { ...agentReplyRoster, prefs: { enterToSend: false } },
    actions: {
      editAgentMessage: (...args) => {
        edits.push(args)
        return new Promise((resolve, reject) => { acceptEdit = resolve; rejectEdit = reject })
      },
      forkSession: () => assert.fail('editing must keep the current chat'),
      send: () => assert.fail('editing must not append an ordinary prompt'),
    },
  }
  const instance = mount(SessionTranscript, props)
  const prompt = (tree = instance.render()) => all(tree, node => hasClass(node, 'dsb-dsh-user'))[0]
  const editor = (row = prompt()) => all(row, node => node.type === 'form' && hasClass(node, 'dsb-agent-message-editor'))[0]
  const textarea = (row = prompt()) => all(row, node => node.type === 'textarea')[0]
  const button = (label, row = prompt()) => all(row, node => node.type === 'button' && textOf(node) === label)[0]
  const event = (fields = {}) => ({ ...fields, preventDefault() {}, stopPropagation() {} })
  let focusRestored = false
  const open = () => {
    const more = all(prompt(), node => node.props?.['aria-label'] === 'Message actions')[0]
    assert.ok(more)
    more.props.ref({
      focus() { focusRestored = true },
      getBoundingClientRect: () => ({ left: 300, right: 328, top: 100, bottom: 128, width: 28 }),
    })
    more.props.onClick()
    instance.render()
    const item = button('Edit message')
    assert.ok(item && item.props.role === 'menuitem')
    item.props.onClick()
  }
  try {
    open()
    const row = prompt()
    assert.equal(row.props['data-bt-message-session'], props.sessionId)
    assert.ok(hasClass(editor(row), 'dsb-dsh-user-bubble'))
    assert.equal(textarea(row).props.value, 'Original prompt')
    assert.deepEqual(selection, [15, 15])
    assert.match(textOf(row), /requirements\.md/)
    assert.equal(button('Send', row).props.disabled, false)
    button('Cancel', row).props.onClick()
    assert.equal(editor(), undefined)
    assert.match(textOf(prompt()), /Original prompt/)
    await tick()
    assert.equal(focusRestored, true)
    assert.deepEqual(edits, [])

    open()
    editor().props.onSubmit(event())
    assert.deepEqual(plain(edits), [[props.sessionId, { seq: 2, text: 'Original prompt', requestId: 'request-1' }]])
    acceptEdit()
    await tick()

    open()
    textarea().props.onChange({ target: { value: '   ' } })
    assert.equal(button('Send').props.disabled, true)
    editor().props.onSubmit(event())
    textarea().props.onChange({ target: { value: 'Revised prompt' } })
    textarea().props.onKeyDown(event({ key: 'Enter' }))
    textarea().props.onKeyDown(event({ key: 'Enter', ctrlKey: true, nativeEvent: { isComposing: true } }))
    assert.equal(edits.length, 1)
    const blocked = prompt(instance.render({ ...props, historyEditBlocked: true }))
    assert.equal(button('Send', blocked).props.disabled, true)
    editor(blocked).props.onSubmit(event())
    assert.equal(edits.length, 1)
    instance.render(props)

    const form = editor()
    form.props.onSubmit(event())
    form.props.onSubmit(event())
    assert.equal(edits.length, 2)
    assert.deepEqual(plain(edits[1]), [props.sessionId, { seq: 2, text: 'Revised prompt', requestId: 'request-2' }])
    assert.equal(textarea().props.readOnly, true)
    assert.equal(button('Cancel').props.disabled, true)
    rejectEdit(new Error('Unable to confirm the edit'))
    await tick()
    assert.equal(textarea().props.value, 'Revised prompt')
    assert.match(textOf(all(prompt(), node => node.props?.role === 'alert')), /Unable to confirm the edit/)

    textarea().props.onKeyDown(event({ key: 'Enter', ctrlKey: true }))
    assert.equal(edits.length, 3)
    assert.deepEqual(edits[1], edits[2])
    acceptEdit()
    await tick()
    assert.equal(editor(), undefined)
  } finally {
    instance.unmount()
    sandbox.crypto = previousCrypto
    delete field.value
    delete field.setSelectionRange
  }
})

test('Agent does not offer historical editing for open turns or other clients’ prompts', () => {
  const prompt = source => ({ type: 'user/message', data: { turn: 1, source, content: [{ type: 'text', text: 'Prompt' }] } })
  const start = { type: 'turn/start', data: { turn: 1 } }
  const finish = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  const owner = prompt({ kind: 'user' })
  const props = {
    sessionId: 'agent-native-reply', classic: true, agentCommands: true, roster: agentReplyRoster,
    actions: { editAgentMessage: () => assert.fail('rendering an edit control must not replay a turn') },
  }
  const instance = mount(SessionTranscript, props)
  const countEditControls = options => all(instance.render({ ...props, ...options }), node => node.props?.['aria-label'] === 'Message actions').length
  try {
    assert.equal(countEditControls({ log: agentReplyLog([start, owner, finish]) }), 1)
    assert.equal(countEditControls({ log: agentReplyLog([start, owner]) }), 0)
    assert.equal(countEditControls({ log: agentReplyLog([start, owner, finish]), running: true }), 0)
    assert.equal(countEditControls({ log: agentReplyLog([start, owner, finish]), readOnly: true }), 0)
    assert.equal(countEditControls({ log: agentReplyLog([start, prompt({ kind: 'user', principal: { kind: 'api' } }), finish]) }), 0)
    assert.equal(countEditControls({ log: agentReplyLog([start, prompt({ kind: 'user', rpcId: 'momo-library:reference' }), finish]) }), 0)
  } finally { instance.unmount() }
})

test('Agent header edit history opens saved versions in the same conversation', () => {
  const sessionId = 'logical-chat'
  const currentId = 'latest-version'
  const entries = [sessionId, 'middle-version', currentId].map(executionId => ({ executionId }))
  const agent = { id: 'agent', conversationVersions: { [sessionId]: { executionId: currentId, versions: entries } } }
  const opened = []
  let menu
  const actions = {
    openAgentSession: (...args) => opened.push(args),
    openMenu: next => { menu = next },
    closeMenu: () => { menu = null },
  }
  const props = {
    sessionId, executionId: currentId, agent,
    useSessions: selector => selector({ byId: { [sessionId]: { title: 'Chat', blank: false } } }),
    actions,
  }
  const instance = mount(ClassicHeader, props)
  const openHistory = options => {
    const [trigger] = all(instance.render(options), node => node.type === 'button' && node.props?.['aria-label'] === 'Session actions')
    assert.ok(trigger)
    trigger.props.onClick({ stopPropagation() {}, clientX: 300, clientY: 128, detail: 1 })

    const menuInstance = mount(ContextMenu, { menu, roster: { agentsById: { [agent.id]: agent } }, actions, useSessions: props.useSessions })
    try {
      const [history] = all(menuInstance.render(), node => node.props?.role === 'menuitem' && textOf(node) === 'View edit history')
      assert.ok(history)
      history.props.onClick()
      assert.equal(menu, null)
    } finally {
      menuInstance.unmount()
    }

    const [dialog] = all(instance.render(), node => node.props?.role === 'dialog' && node.props['aria-label'] === 'View edit history')
    assert.ok(dialog)
    return all(dialog, node => node.type === 'button' && hasClass(node, 'dsb-agent-edit-history-row'))
  }
  Object.assign(field, {
    offsetHeight: 160,
    offsetWidth: 200,
    getBoundingClientRect: () => ({ left: 300, top: 128, width: 200, height: 160 }),
  })
  try {
    const versions = openHistory(props)
    assert.deepEqual(versions.map(textOf), ['Version 3 (current)', 'Version 2', 'Version 1'])
    assert.deepEqual(versions.map(node => node.props['aria-current']), ['true', undefined, undefined])
    versions[2].props.onClick()
    instance.render()
    assert.deepEqual(plain(opened), [[sessionId, { executionId: sessionId }]])

    const oldView = openHistory({ ...props, executionId: sessionId, readOnly: true })
    assert.deepEqual(oldView.map(node => node.props['aria-current']), [undefined, undefined, 'true'])
    oldView[0].props.onClick()
    assert.deepEqual(plain(opened), [[sessionId, { executionId: sessionId }], [sessionId]])
  } finally {
    instance.unmount()
    delete field.getBoundingClientRect
    delete field.offsetHeight
    delete field.offsetWidth
  }
})

test('Agent leaves partial and progress replies without actions when a turn closes without an answer', async t => {
  const completed = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  const cases = [
    ['stopped', [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }]],
    ['failed', [{ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'Connection lost' } } } }]],
    ['tool-only close', [
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'read', name: 'read_file', arguments: '{"path":"README.md"}' } },
      { type: 'tool/result', data: { turn: 1, step: 1, callId: 'read', message: { toolCallId: 'read', content: [{ type: 'text', text: 'Read the file.' }], isError: false } } },
      completed,
    ]],
    ['after user steering', [
      { type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Skip that.' }] } },
      completed,
    ]],
  ]
  for (const [name, tail] of cases) await t.test(name, () => {
    const log = agentReplyLog([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { turn: 1, step: 1, ...(name === 'stopped' ? { interrupted: true } : {}), message: { content: [{ type: 'text', text: 'I am reading the file.' }] } } },
      ...tail,
    ])
    const instance = mount(SessionTranscript, {
      log, sessionId: 'agent-native-reply', classic: true, agentCommands: true,
      roster: agentReplyRoster, actions: {},
    })
    try {
      const tree = instance.render()
      assert.match(textOf(tree), /I am reading the file\./)
      assert.equal(all(tree, node => hasClass(node, 'dsb-dsh-asst-actions')).length, 0)
    } finally { instance.unmount() }
  })
})

test('Agent retains reply actions for a completed answer when a history page omits its turn start', () => {
  const { log } = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 'agent-native-reply', cwd: '/repo' }, cursor: 43, hasMore: true,
    records: [
      { type: 'event', event: { type: 'assistant/message', seq: 42, data: { turn: 7, step: 2, message: { content: [{ type: 'text', text: 'The saved answer.' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 43, data: { turn: 7, reason: { kind: 'completed' } } } },
    ],
  })
  const props = {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true,
    roster: agentReplyRoster, actions: { forkSession: () => assert.fail('rendering the menu must not start a fork') },
  }
  const instance = mount(SessionTranscript, props)
  const countMenus = tree => all(tree, node => node.props?.['aria-label'] === 'Message actions').length
  try {
    const tree = instance.render()
    const reply = all(tree, node => hasClass(node, 'dsb-dsh-asst'))[0]
    assert.match(textOf(reply), /The saved answer\./)
    assert.equal(all(reply, node => node.props?.['aria-label'] === 'Copy').length, 1)
    assert.equal(countMenus(reply), 1)
    assert.equal(countMenus(instance.render({ ...props, readOnly: true })), 0)
    assert.equal(countMenus(instance.render({ ...props, parent: 'parent-session' })), 0)
    assert.equal(countMenus(instance.render({ ...props, log: { ...log, header: { ...log.header, origin: 'side' } } })), 0)
  } finally { instance.unmount() }
})

test('Agent shows compact context and running feedback before a reply while Bot mode keeps its existing presentation', () => {
  const log = agentReplyLog([
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please continue.' }] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'developer/message', data: { turn: 1, message: { source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: 'Available skills for this turn.' }] } } },
  ])
  const props = { log, sessionId: 'agent-native-reply', roster: agentReplyRoster, actions: {} }
  const agent = mount(SessionTranscript, { ...props, classic: true, agentCommands: true, running: true })
  const bot = mount(SessionTranscript, { ...props, classic: false, agentCommands: false, running: true })
  try {
    const tree = agent.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 1, 'the current turn visibly waits before its first output')
    assert.equal(all(tree, n => n.props?.['data-context-compact'] !== undefined).length, 1, 'Agent context is a compact native-style row')
    assert.match(textOf(tree), /skill-catalog/)
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 0, 'status must not fabricate an assistant reply')
    const botTree = bot.render()
    assert.equal(all(botTree, n => hasClass(n, 'dsb-agent-running') || hasClass(n, 'dsb-agent-process')).length, 0, 'native Agent process UI does not affect Bot chat')
    assert.doesNotMatch(textOf(botTree), /skill-catalog|Available skills for this turn/)
    assert.equal(all(botTree, n => hasClass(n, 'bt-umsg')).length, 1)
  } finally {
    agent.unmount()
    bot.unmount()
  }
})

test('Agent condenses a long failed turn while keeping partial replies, outputs, and recovery controls visible', () => {
  const turn = 2
  const step = 1
  const call = (name, callId, args, text = 'Done.') => [
    { type: 'tool/call', data: { turn, step, callId, name, arguments: args } },
    { type: 'tool/result', data: { turn, step, message: { toolCallId: callId, content: [{ type: 'text', text }], isError: false } } },
  ]
  const commentary = 'I will inspect the inputs first.'
  const partial = 'The template is ready for your review.'
  const log = agentReplyLog([
    { type: 'turn/start', data: { turn } },
    { type: 'developer/message', data: { turn, message: { source: { kind: 'time-context', form: 'notice' }, content: [{ type: 'text', text: 'Current time context.' }] } } },
    { type: 'assistant/message', data: { turn, step, message: { content: [{ type: 'text', text: commentary }] } } },
    ...call('skill', 'skill', { name: 'sample-tooling' }),
    ...call('todo_write', 'plan', { todos: [{ content: 'Check the input files.', status: 'in_progress' }] }),
    ...Array.from({ length: 12 }, (_, index) => call('read_file', `file-${index}`, { path: `fixtures/input-${index}.txt` })).flat(),
    { type: 'assistant/message', data: { turn, step: 2, message: { content: [{ type: 'text', text: partial }] } } },
    { type: 'deliverables/presented', data: { turn, files: [{ path: '/repo/results/template.txt', description: 'Reviewable output' }] } },
    { type: 'llm/retry', data: { turn, retry: 1 } },
    { type: 'turn/end', data: { turn, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'Provider is unavailable.' } } } },
  ])
  const opened = []
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: { openSessionTrace: (...args) => opened.push(args) }, forceFullMount: true,
  })
  try {
    let tree = instance.render()
    const toggles = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))
    assert.equal(toggles.length, 1)
    assert.match(textOf(toggles[0]), /Failed/)
    assert.equal(toggles[0].props.disabled, true, 'the failed turn remains open')
    const groups = all(tree, n => hasClass(n, 'dsb-agent-work-group'))
    assert.equal(groups.length, 1, 'adjacent work shares one disclosure even in a failed turn')
    const [workToggle] = all(groups[0], n => hasClass(n, 'dsb-agent-work-toggle'))
    const [workItems] = all(groups[0], n => hasClass(n, 'dsb-agent-work-items'))
    assert.equal(workToggle.props['aria-expanded'], false)
    assert.equal(workToggle.props['aria-controls'], workItems.props.id)
    assert.equal(workItems.props.hidden, true)
    assert.match(textOf(workToggle), /12/)
    assert.match(textOf(workItems), new RegExp(commentary, 'u'))
    assert.doesNotMatch(textOf(workItems), /The template is ready|template\.txt|Too many requests/)
    assert.match(textOf(tree), /The template is ready for your review\./)
    assert.match(textOf(tree), /template\.txt/)
    const anchors = all(workItems, n => /^file-\d+$/.test(n.props?.['data-bt-call-id'] ?? ''))
    assert.deepEqual(anchors.map(n => n.props['data-bt-anchor-key']), Array.from({ length: 12 }, (_, index) => `call:file-${index}`))
    const inspect = all(tree, n => n.type === 'button' && textOf(n) === 'Inspect')
    assert.equal(inspect.length, 2)
    for (const process of all(tree, n => hasClass(n, 'dsb-agent-process'))) {
      assert.equal(all(process, n => n.type === 'button' && textOf(n) === 'Inspect').length, 0, 'retry and failure actions cannot be hidden by process collapse')
    }
    for (const button of inspect) button.props.onClick()
    assert.deepEqual(plain(opened), [['agent-native-reply', { turn, seq: log.cursor - 1 }], ['agent-native-reply', { turn, seq: log.cursor }]])
    assert.match(textOf(tree), /Too many requests\. Wait a moment, then try again\./, 'the existing actionable failure message remains visible')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 0)
    workToggle.props.onClick()
    tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-work-items'))[0].props.hidden, false)
    assert.equal(all(tree, n => n.props?.['data-bt-call-id'] === 'file-11').length, 1)
  } finally { instance.unmount() }
})

test('Agent exposes active tools and pending questions while keeping tool disclosure state on settlement', () => {
  const turn = 1
  const step = 1
  const read = { type: 'tool/call', data: { turn, step, callId: 'live-read', name: 'read_file', arguments: { path: 'fixture.txt' } } }
  const questionnaire = { type: 'tool/call', data: { turn, step, callId: 'pending-question', name: 'ask_user_question', arguments: {} } }
  const result = { type: 'tool/result', data: { turn, step, message: { toolCallId: 'live-read', content: [{ type: 'text', text: 'Read.' }] } } }
  const events = [{ type: 'turn/start', data: { turn } }, read, questionnaire]
  const registry = createSlotRegistry()
  registry.register({ name: TOOL_VIEW_SLOT, key: 'read_file' }, ({ useDisclosure }) => {
    const { expanded, toggle } = useDisclosure()
    return react.createElement('button', { className: 'test-read-detail', onClick: toggle, 'aria-expanded': expanded }, 'Read detail')
  })
  const props = {
    sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: true,
    roster: agentReplyRoster, actions: {}, registry,
  }
  const instance = mount(SessionTranscript, { ...props, log: agentReplyLog(events) })
  try {
    let tree = instance.render()
    const inView = (node, predicate) => {
      if (Array.isArray(node)) return node.flatMap(child => inView(child, predicate))
      if (!node || typeof node !== 'object' || node.props?.hidden) return []
      return [...(predicate(node) ? [node] : []), ...inView(node.props?.children, predicate)]
    }
    const question = n => n.props?.['data-bt-call-id'] === 'pending-question'
    const detail = n => hasClass(n, 'test-read-detail')
    let work = all(tree, n => hasClass(n, 'dsb-agent-work-group'))[0]
    assert.equal(inView(work, detail).length, 1, 'the in-flight reading card is available without opening past activity')
    assert.equal(all(work, question).length, 0, 'the pending question is not inside the work group')
    assert.equal(inView(tree, question).length, 1)
    inView(work, detail)[0].props.onClick()

    tree = instance.render({ ...props, log: agentReplyLog([events[0], read, result, questionnaire]) })
    work = all(tree, n => hasClass(n, 'dsb-agent-work-group'))[0]
    assert.equal(inView(work, detail).length, 0, 'settled reading collapses while the question remains visible')
    assert.equal(inView(tree, question).length, 1)
    all(work, n => hasClass(n, 'dsb-agent-work-toggle'))[0].props.onClick()
    tree = instance.render()
    assert.equal(inView(tree, detail)[0].props['aria-expanded'], true, 'the mounted reading card retains the detail the user opened')
  } finally { instance.unmount() }
})

test('Agent preserves assistant replies whose turn metadata is outside the history window', () => {
  const log = agentReplyLog([
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'Earlier process evidence.' }, { type: 'text', text: 'This reply has no retained turn metadata.' }] } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const tree = instance.render()
    const replies = all(tree, n => hasClass(n, 'dsb-dsh-asst'))
    assert.equal(replies.length, 1, 'missing turn metadata cannot drop or duplicate the reply')
    assert.match(textOf(replies[0]), /This reply has no retained turn metadata\./)
    assert.equal(all(tree, n => n.type === 'markdown').length, 1)
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle')).length, 0, 'unknown history is not labeled as a completed turn')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 0)
  } finally { instance.unmount() }
})

test('Agent folds successful turn zero when its opening user message follows turn/start', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'user/message', seq: 1, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'Opening message after the turn starts.' }] } },
    { type: 'developer/message', seq: 2, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Opening runtime context.' }] } } },
    { type: 'assistant/message', seq: 3, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'Turn zero finished successfully.' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const tree = instance.render()
    const toggles = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))
    assert.equal(toggles.length, 1)
    assert.equal(toggles[0].props['aria-expanded'], false, 'an opening input is not misclassified as interleaved user input')
    const processes = all(tree, n => hasClass(n, 'dsb-agent-process'))
    assert.ok(processes.length > 0)
    assert.ok(processes.every(n => n.props.hidden === true))
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-user-bubble')).length, 1)
    for (const process of processes) {
      assert.equal(all(process, n => hasClass(n, 'dsb-dsh-user-bubble') || hasClass(n, 'dsb-dsh-asst')).length, 0)
    }
    assert.match(textOf(toggles[0]), /Completed in 4s/)
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 1)
  } finally { instance.unmount() }
})

test('Agent keeps the complete opening system prompt in the trace and starts chat with the user before one successful turn header', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'system/message', seq: 1, data: { turn: 0, message: { source: { kind: 'system-prompt', form: 'instructions' }, content: [{ type: 'text', text: 'Opening system instructions.' }] } } },
    { type: 'user/message', seq: 2, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'The opening desktop user message.' }] } },
    { type: 'developer/message', seq: 3, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Runtime context after the user.' }] } } },
    { type: 'assistant/message', seq: 4, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'The desktop opening turn is complete.' }] } } },
    { type: 'turn/end', seq: 5, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const tree = instance.render()
    const toggles = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))
    assert.equal(toggles.length, 1, 'the opening system prompt must not create a second completion header')
    assert.equal(toggles[0].props['aria-expanded'], false, 'the opening prompt is not treated as interleaved work')
    const timeline = textOf(tree)
    assert.doesNotMatch(timeline, /system-prompt|Opening system instructions\./, 'the full model prompt does not appear in normal chat')
    assert.ok(timeline.indexOf('The opening desktop user message.') < timeline.indexOf('Completed in 5s'), 'the turn completion header belongs after the opening user input')
    const processes = all(tree, n => hasClass(n, 'dsb-agent-process'))
    assert.ok(processes.length > 0)
    assert.ok(processes.every(n => n.props.hidden === true))
    const contextGroups = all(tree, n => hasClass(n, 'dsb-agent-context-group'))
    assert.equal(contextGroups.length, 1)
    assert.match(textOf(contextGroups[0]), /runtime-context/)
    assert.doesNotMatch(textOf(contextGroups[0]), /system-prompt|Opening system instructions/)
    const trace = buildSessionTrace(log)
    const prompt = trace.find(entry => entry.type === 'system/message')
    assert.equal(prompt.seq, 1)
    assert.equal(prompt.context.source.kind, 'system-prompt')
    assert.equal(prompt.context.content[0].text, 'Opening system instructions.', 'diagnostics retain the original prompt')
    assert.equal(log.events.find(event => event.seq === 1).data.message.content[0].text, 'Opening system instructions.', 'presentation does not mutate raw history')
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 1)
    assert.match(timeline, /The desktop opening turn is complete\./)
  } finally { instance.unmount() }
})

const injectedContextEvents = [
  { type: 'turn/start', seq: 0, data: { turn: 0 } },
  { type: 'system/message', seq: 1, data: { turn: 0, message: { source: { kind: 'system-prompt', form: 'instructions' }, content: [{ type: 'text', text: 'Complete initial system prompt.' }] } } },
  { type: 'user/message', seq: 2, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'The visible user request.' }] } },
  { type: 'developer/message', seq: 3, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Runtime context details.' }] } } },
  { type: 'developer/message', seq: 4, data: { turn: 0, message: { source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: 'Available skill details.' }] } } },
  { type: 'developer/message', seq: 5, data: { turn: 0, message: { source: { kind: 'time-context', form: 'notice' }, content: [{ type: 'text', text: 'Current time details.' }] } } },
  { type: 'assistant/message', seq: 6, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'The visible assistant answer.' }] } } },
]

test('Agent groups injected context behind a secondary disclosure while generating and leaves the user and reply outside it', () => {
  const instance = mount(SessionTranscript, {
    log: agentReplyLog(injectedContextEvents), sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: true,
    roster: agentReplyRoster, actions: {},
  })
  try {
    let tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle')).length, 0, 'an active turn has no completion header')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 1)
    let groups = all(tree, n => hasClass(n, 'dsb-agent-context-group'))
    assert.equal(groups.length, 1, 'consecutive machine injections share one secondary disclosure')
    let contextToggle = all(tree, n => hasClass(n, 'dsb-agent-context-toggle'))[0]
    assert.ok(contextToggle)
    assert.match(textOf(contextToggle), /Injected context/)
    assert.equal(contextToggle.props['aria-expanded'], false)
    let contextItems = all(tree, n => hasClass(n, 'dsb-agent-context-items'))[0]
    assert.equal(contextItems.props.hidden, true, 'generating does not force every injected producer open')
    assert.equal(all(groups[0], n => n.props?.['data-context-compact'] !== undefined).length, 3)
    assert.equal(all(tree, n => n.props?.['data-context-compact'] !== undefined).length, 3, 'context rows are not repeated outside their group')
    assert.equal(all(groups[0], n => hasClass(n, 'dsb-dsh-user-bubble') || hasClass(n, 'dsb-dsh-asst')).length, 0)
    assert.ok(textOf(tree).indexOf('The visible user request.') < textOf(tree).indexOf('Injected context'))
    assert.doesNotMatch(textOf(tree), /system-prompt|Complete initial system prompt/)
    contextToggle.props.onClick()
    tree = instance.render()
    contextToggle = all(tree, n => hasClass(n, 'dsb-agent-context-toggle'))[0]
    contextItems = all(tree, n => hasClass(n, 'dsb-agent-context-items'))[0]
    assert.equal(contextToggle.props['aria-expanded'], true)
    assert.equal(contextItems.props.hidden, false)
    for (const producer of ['runtime-context', 'skill-catalog', 'time-context']) assert.match(textOf(contextItems), new RegExp(producer))
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 1)
  } finally { instance.unmount() }
})

test('Agent completion and injected context have independent disclosure states without hiding the answer', () => {
  const log = agentReplyLog([
    ...injectedContextEvents,
    { type: 'turn/end', seq: 7, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    let tree = instance.render()
    let processToggle = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0]
    assert.equal(processToggle.props['aria-expanded'], false)
    assert.ok(all(tree, n => hasClass(n, 'dsb-agent-process')).every(n => n.props.hidden === true))
    let contextToggle = all(tree, n => hasClass(n, 'dsb-agent-context-toggle'))[0]
    assert.ok(contextToggle, 'the completed process retains its secondary context control')
    assert.equal(contextToggle.props['aria-expanded'], false)
    processToggle.props.onClick()
    tree = instance.render()
    contextToggle = all(tree, n => hasClass(n, 'dsb-agent-context-toggle'))[0]
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0].props['aria-expanded'], true)
    assert.equal(contextToggle.props['aria-expanded'], false, 'opening the process does not force open injected details')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-context-items'))[0].props.hidden, true)
    contextToggle.props.onClick()
    tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-context-items'))[0].props.hidden, false)
    const reply = all(tree, n => hasClass(n, 'dsb-dsh-asst'))
    assert.equal(reply.length, 1)
    assert.match(textOf(reply[0]), /The visible assistant answer\./)
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-running')).length, 0)
    processToggle = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0]
    processToggle.props.onClick()
    tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0].props['aria-expanded'], false)
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 1)
  } finally { instance.unmount() }
})

test('Agent can display opening injected context after its user without rewriting raw event order', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'developer/message', seq: 1, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Opening context recorded before the user.' }] } } },
    { type: 'user/message', seq: 2, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'The opening user owns this turn.' }] } },
    { type: 'assistant/message', seq: 3, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'This is the reply.' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const tree = instance.render()
    const rendered = textOf(tree)
    assert.ok(rendered.indexOf('The opening user owns this turn.') < rendered.indexOf('Injected context'), 'the initial user is not sandwiched between machine context rows')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle')).length, 1)
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0].props['aria-expanded'], false)
    assert.deepEqual(plain(log.events.map(event => [event.seq, event.type])), [[0, 'turn/start'], [1, 'developer/message'], [2, 'user/message'], [3, 'assistant/message'], [4, 'turn/end']])
    assert.equal(buildSessionTrace(log)[1].data.message.content[0].text, 'Opening context recorded before the user.')
  } finally { instance.unmount() }
})

test('Agent keeps a mid-turn user in place after tool evidence instead of hoisting it before prior context and output', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'developer/message', seq: 1, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Context preceding ongoing work.' }] } } },
    { type: 'assistant/message', seq: 2, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'Earlier assistant progress.' }] } } },
    { type: 'tool/call', seq: 3, data: { turn: 0, step: 0, callId: 'before-steer', name: 'read_file', arguments: '{"path":"README.md"}' } },
    { type: 'tool/result', seq: 4, data: { turn: 0, step: 0, callId: 'before-steer', message: { toolCallId: 'before-steer', content: [{ type: 'text', text: 'Earlier tool output.' }], isError: false } } },
    { type: 'user/message', seq: 5, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'Mid-turn user guidance.' }] } },
    { type: 'developer/message', seq: 6, data: { turn: 0, message: { source: { kind: 'time-context', form: 'notice' }, content: [{ type: 'text', text: 'Context after the guidance.' }] } } },
    { type: 'assistant/message', seq: 7, data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: 'Later assistant answer.' }] } } },
    { type: 'turn/end', seq: 8, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    const tree = instance.render()
    const timeline = textOf(tree)
    assert.ok(timeline.indexOf('Context preceding ongoing work.') < timeline.indexOf('Mid-turn user guidance.'))
    assert.ok(timeline.indexOf('Earlier assistant progress.') < timeline.indexOf('Mid-turn user guidance.'))
    assert.ok(timeline.indexOf('Mid-turn user guidance.') < timeline.indexOf('Context after the guidance.'))
    assert.ok(timeline.indexOf('Mid-turn user guidance.') < timeline.indexOf('Later assistant answer.'))
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-user-bubble')).length, 1)
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 2)
    for (const group of all(tree, n => hasClass(n, 'dsb-agent-context-group'))) {
      assert.equal(all(group, n => hasClass(n, 'dsb-dsh-user-bubble') || hasClass(n, 'dsb-dsh-asst')).length, 0)
    }
  } finally { instance.unmount() }
})

test('Agent retains section-attributed system prompt updates at their mid-turn position while hiding the initial full prompt', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'system/message', seq: 1, surfaceOp: 'append', data: { turn: 0, message: {
      role: 'system', source: { kind: 'system-prompt', reset: true, sections: [{ name: 'identity', state: 'active', order: 1, contentIndex: 0 }] },
      content: [{ type: 'text', text: 'Initial identity is not normal chat.' }],
    } } },
    { type: 'user/message', seq: 2, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect and update the plan.' }] } },
    { type: 'developer/message', seq: 3, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Runtime before the plan update.' }] } } },
    { type: 'assistant/message', seq: 4, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'Progress before the system update.' }] } } },
    { type: 'tool/call', seq: 5, data: { turn: 0, step: 0, callId: 'inspect-plan', name: 'read_file', arguments: '{"path":"plan.md"}' } },
    { type: 'tool/result', seq: 6, data: { turn: 0, step: 0, callId: 'inspect-plan', message: { toolCallId: 'inspect-plan', content: [{ type: 'text', text: 'Previous plan.' }], isError: false } } },
    { type: 'system/message', seq: 7, surfaceOp: 'append', data: { turn: 0, message: {
      role: 'system', source: { kind: 'system-prompt', reset: false, sections: [{ name: 'plan', state: 'active', order: 100, contentIndex: 0 }] },
      content: [{ type: 'text', text: 'The section-attributed plan changed.' }],
    } } },
    { type: 'assistant/message', seq: 8, data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: 'Final answer after the system update.' }] } } },
    { type: 'turn/end', seq: 9, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {},
  })
  try {
    let tree = instance.render()
    let timeline = textOf(tree)
    assert.doesNotMatch(timeline, /Initial identity is not normal chat/)
    assert.ok(timeline.indexOf('Progress before the system update.') < timeline.indexOf('The section-attributed plan changed.'), 'the update cannot move into the opening context batch')
    assert.ok(timeline.indexOf('The section-attributed plan changed.') < timeline.indexOf('Final answer after the system update.'))
    const processToggle = all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0]
    if (processToggle?.props['aria-expanded'] === false) processToggle.props.onClick()
    tree = instance.render()
    const updateRow = all(tree, n => hasClass(n, 'dsb-context-row') && textOf(n).includes('The section-attributed plan changed.'))[0]
    assert.ok(updateRow, 'the retained update remains independently inspectable at its recorded position')
    assert.equal(updateRow.type, 'details')
    assert.equal(updateRow.props['data-context-compact'], '')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-context-group') && textOf(n).includes('The section-attributed plan changed.')).length, 0, 'a system instruction update is not merged into the opening injection group')
    timeline = textOf(tree)
    assert.equal(timeline.split('The section-attributed plan changed.').length - 1, 1)
    assert.equal(all(tree, n => hasClass(n, 'dsb-dsh-asst')).length, 2)
    const tracePrompts = buildSessionTrace(log).filter(entry => entry.type === 'system/message')
    assert.deepEqual(plain(tracePrompts.map(entry => [entry.seq, entry.context.source.reset, entry.context.source.sections[0].name])), [[1, true, 'identity'], [7, false, 'plan']])
  } finally { instance.unmount() }
})

test('Agent separates injected context groups around assistant and tool rows without nesting interactive tool controls inside context', () => {
  const log = agentReplyLog([
    { type: 'turn/start', seq: 0, data: { turn: 0 } },
    { type: 'user/message', seq: 1, data: { turn: 0, source: { kind: 'user' }, content: [{ type: 'text', text: 'Check this file.' }] } },
    { type: 'developer/message', seq: 2, data: { turn: 0, message: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'First injected batch.' }] } } },
    { type: 'assistant/message', seq: 3, data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'Progress separating the injected batches.' }] } } },
    { type: 'tool/call', seq: 4, data: { turn: 0, step: 0, callId: 'read-between-contexts', name: 'read_file', arguments: '{"path":"README.md"}' } },
    { type: 'tool/result', seq: 5, data: { turn: 0, step: 0, callId: 'read-between-contexts', message: { toolCallId: 'read-between-contexts', content: [{ type: 'text', text: 'File contents.' }], isError: false } } },
    { type: 'developer/message', seq: 6, data: { turn: 0, message: { source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: 'Second injected batch.' }] } } },
    { type: 'assistant/message', seq: 7, data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: 'Final answer after both batches.' }] } } },
    { type: 'turn/end', seq: 8, data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const registry = createSlotRegistry()
  let clicks = 0
  registry.register({ name: TOOL_VIEW_SLOT, key: 'read_file' }, ({ callId }) => react.createElement('button', {
    className: 'tool-approval-control', 'data-tool-call': callId, onClick: () => { clicks += 1 },
  }, 'Inspect file action'))
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster: agentReplyRoster, actions: {}, registry,
  })
  try {
    let tree = instance.render()
    const groups = all(tree, n => hasClass(n, 'dsb-agent-context-group'))
    assert.equal(groups.length, 2, 'only consecutive context rows share a secondary disclosure')
    assert.match(textOf(groups[0]), /runtime-context/)
    assert.match(textOf(groups[1]), /skill-catalog/)
    for (const group of groups) {
      assert.equal(all(group, n => hasClass(n, 'tool-approval-control') || hasClass(n, 'dsb-dsh-asst')).length, 0, 'context folding cannot contain a reply or interactive tool view')
    }
    let controls = all(tree, n => hasClass(n, 'tool-approval-control'))
    assert.equal(controls.length, 1)
    assert.equal(controls[0].props['data-tool-call'], 'read-between-contexts')
    const timeline = textOf(tree)
    assert.ok(timeline.indexOf('First injected batch.') < timeline.indexOf('Progress separating the injected batches.'))
    assert.ok(timeline.indexOf('Progress separating the injected batches.') < timeline.indexOf('Inspect file action'))
    assert.ok(timeline.indexOf('Inspect file action') < timeline.indexOf('Second injected batch.'))
    all(tree, n => hasClass(n, 'dsb-agent-process-toggle'))[0].props.onClick()
    tree = instance.render()
    const work = all(tree, n => hasClass(n, 'dsb-agent-work-toggle'))[0]
    if (work.props['aria-expanded'] === false) work.props.onClick()
    tree = instance.render()
    controls = all(tree, n => hasClass(n, 'tool-approval-control'))
    assert.equal(controls.length, 1)
    assert.equal(controls[0].props['data-tool-call'], 'read-between-contexts')
    controls[0].props.onClick()
    assert.equal(clicks, 1, 'the preserved tool control still operates after process disclosure')
    assert.equal(all(tree, n => hasClass(n, 'dsb-agent-context-group')).length, 2)
  } finally { instance.unmount() }
})

test('Agent legacy assistant slots own each complete row once and react to registration changes without duplicating reasoning', () => {
  const log = agentReplyLog([
    { type: 'turn/start', data: { turn: 0 } },
    { type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'reasoning', text: 'Reasoning bundled with the reply.' }, { type: 'text', text: 'A complete assistant reply.' }] } } },
    { type: 'assistant/message', data: { turn: 0, step: 1, message: { content: [{ type: 'reasoning', text: 'A reasoning-only assistant step.' }] } } },
    { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
  ])
  const roster = { ...agentReplyRoster, prefs: { thinking: false } }
  const registry = createSlotRegistry()
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-native-reply', classic: true, agentCommands: true, running: false,
    roster, actions: {}, registry,
  })
  let unregister
  try {
    let tree = instance.render()
    assert.equal(all(tree, n => n.type === 'markdown').length, 1)
    const received = []
    unregister = registry.register({ name: CHAT_NODE_SLOT, key: 'assistant' }, ({ row, groupPart }) => {
      received.push({ row, groupPart })
      return react.createElement('div', { className: 'legacy-assistant-view' }, row.reasoning, ...row.texts)
    })
    tree = instance.render()
    assert.equal(received.length, 2, 'the legacy extension receives each complete assistant row exactly once')
    assert.ok(received.every(item => item.groupPart === 'full'))
    assert.equal(received[0].row.reasoning, 'Reasoning bundled with the reply.')
    assert.deepEqual(plain(received[0].row.texts), ['A complete assistant reply.'])
    assert.equal(received[1].row.reasoning, 'A reasoning-only assistant step.', 'reasoning-only rows still reach the extension when default thinking is hidden')
    assert.deepEqual(plain(received[1].row.texts), [])
    assert.equal(all(tree, n => hasClass(n, 'legacy-assistant-view')).length, 2)
    assert.equal(all(tree, n => n.type === 'thinking' || n.type === 'markdown').length, 0, 'default reasoning and reply renderers do not duplicate the extension output')
    const rendered = textOf(tree)
    for (const line of ['Reasoning bundled with the reply.', 'A complete assistant reply.', 'A reasoning-only assistant step.']) {
      assert.equal(rendered.split(line).length - 1, 1)
    }
    unregister()
    unregister = undefined
    tree = instance.render()
    assert.equal(all(tree, n => hasClass(n, 'legacy-assistant-view')).length, 0)
    assert.equal(all(tree, n => n.type === 'markdown').length, 1, 'removing the extension restores the default reply without data loss')
    assert.equal(all(tree, n => n.type === 'thinking').length, 0, 'the restored default renderer still respects hidden thinking')
    assert.match(textOf(tree), /A complete assistant reply\./)
  } finally {
    unregister?.()
    instance.unmount()
  }
})

test('finished Agent replies offer shared system reading and silence it when the transcript unmounts', async () => {
  const utterances = []
  let cancelled = 0
  sandbox.window.speechSynthesis = { speak: value => utterances.push(value), cancel() { cancelled += 1 } }
  sandbox.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  const { log } = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 'agent-reading', cwd: '/repo' }, cursor: 3, hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '**Read this reply**.' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  })
  const instance = mount(SessionTranscript, {
    log, sessionId: 'agent-reading', classic: true, agentCommands: true,
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: { deepseekServices: { tts: 'system' } } },
    actions: { synthesizeSpeech() { assert.fail('the system preference must not call a cloud service') } },
  })
  try {
    const tree = instance.render()
    const reader = all(tree, node => node.props?.['aria-label'] === 'Read aloud')[0]
    assert.ok(reader)
    assert.equal(reader.props.className, 'dsb-dsh-act-btn bt-read-aloud')
    reader.props.onClick()
    await tick()
    assert.equal(utterances[0].text, 'Read this reply.')
    assert.equal(all(instance.render(), node => node.props?.['aria-label'] === 'Stop reading').length, 1)
  } finally {
    instance.unmount()
    delete sandbox.window.speechSynthesis
    delete sandbox.SpeechSynthesisUtterance
  }
  assert.ok(cancelled >= 2)
})

test('SessionTranscript in classic DSH mode renders prose, soft user bubbles, hover actions and a time separator while keeping Bot DM unchanged', async () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 'agent-s1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: 1_700_000_000_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize the repo layout.' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1_700_000_002_000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Here is the summary:\n\n- `app/`\n- `ds-bot/`' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1_700_000_003_000, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const baseProps = {
    log,
    sessionId: 'agent-s1',
    bot: undefined,
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions: {},
  }

  // Classic DSH Agent mode: unboxed Markdown prose, soft DSH user bubble, zero bt-time-sep / bt-umsg / Bubbles.
  const classicInst = mount(SessionTranscript, { ...baseProps, classic: true })
  try {
    const tree = classicInst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 1, 'classic DSH transcript keeps the opening time separator')
    assert.equal(all(tree, n => n.props?.className === 'bt-umsg').length, 0, 'classic DSH user prompt does not render MoMo bot bubble')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-bubble').length, 1, 'classic DSH user prompt renders soft-tinted DSH bubble')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-actions').length, 1, 'classic DSH user prompt provides hover action bar')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst').length, 1, 'classic DSH assistant reply renders unboxed editorial container')
    assert.equal(all(tree, n => n.type === 'markdown').length, 1, 'classic DSH assistant reply renders MarkdownText directly without Bot Bubbles')
    assert.equal(all(tree, n => n.type === 'bubbles').length, 0, 'classic DSH assistant reply does not wrap prose in MoMo bot Bubbles')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst-actions').length, 1, 'classic DSH assistant reply renders subtle tail action bar')
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-dsh-asst-time')).length, 1, 'classic DSH assistant timestamp is hover-scoped')
  } finally {
    classicInst.unmount()
  }

  // Bot DM mode (classic: false): preserves iMessage date separator, MoMo bot user bubble, and Bubbles.
  const botInst = mount(SessionTranscript, { ...baseProps, classic: false })
  try {
    const tree = botInst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 1, 'Bot DM keeps time separator')
    assert.equal(all(tree, n => n.props?.className === 'bt-umsg').length, 1, 'Bot DM keeps MoMo bot user bubble')
    assert.equal(all(tree, n => n.type === 'bubbles').length, 1, 'Bot DM keeps MoMo bot assistant Bubbles')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst').length, 0)
  } finally {
    botInst.unmount()
  }
})

test('buildSessionRows preserves closed/superseded ask_user and show_view cards in hidden Bot-to-Bot turns (#2242)', () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 'writer', cwd: '/repo' },
    cursor: 14,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 2 } } },
      { type: 'event', event: { type: 'step/start', seq: 2, time: 1001, data: { turn: 2, step: 1 } } },
      // Regular tool in a hidden Bot-to-Bot turn must stay hidden.
      { type: 'event', event: { type: 'tool/call', seq: 3, time: 1002, data: { turn: 2, step: 1, callId: 'c-bash', name: 'bash', arguments: { command: 'ls' } } } },
      { type: 'event', event: { type: 'tool/result', seq: 4, time: 1003, data: { turn: 2, step: 1, callId: 'c-bash', message: { content: [{ type: 'text', text: 'ok' }] } } } },
      // Closed/superseded ask_user in hidden turn must be kept and settled without INTERRUPTED_ERROR.
      { type: 'event', event: { type: 'tool/call', seq: 5, time: 1004, data: { turn: 2, step: 1, callId: 'c-ask-closed', name: 'ask_user', arguments: { question: 'Pick a name?', options: [{ label: 'Alpha' }] } } } },
      { type: 'event', event: { type: 'tool/result', seq: 6, time: 1005, data: { turn: 2, step: 1, callId: 'c-ask-closed', message: { content: [{ type: 'text', text: 'The question is on screen.' }] } } } },
      // Still-open (unclosed) ask_user in hidden turn stays out of transcript (rendered in dock).
      { type: 'event', event: { type: 'tool/call', seq: 7, time: 1006, data: { turn: 2, step: 1, callId: 'c-ask-open', name: 'ask_user', arguments: { question: 'Still open?', options: [{ label: 'Yes' }] } } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: 1007, data: { turn: 2, step: 1, callId: 'c-ask-open', message: { content: [{ type: 'text', text: 'The question is on screen.' }] } } } },
      // Closed show_view dispatched via PTC inside a hidden turn (parent run_code skipped).
      { type: 'event', event: { type: 'tool/call', seq: 9, time: 1008, data: { turn: 2, step: 1, callId: 'c-ptc-root', name: 'run_code', arguments: { code: 'show_view(...)' } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 10, time: 1009, data: { parentCallId: 'c-ptc-root', rootCallId: 'c-ptc-root', subCallId: 'c-view-closed', name: 'show_view', arguments: { title: 'Pick view', view: {} } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 11, time: 1010, data: { parentCallId: 'c-ptc-root', rootCallId: 'c-ptc-root', subCallId: 'c-view-closed', name: 'show_view', content: [{ type: 'text', text: 'The view is on screen.' }], isError: false } } },
      // Paginated PTC closed show_view where dispatch-start fell before the loaded window.
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: 1011, data: { parentCallId: 'c-ptc-older', rootCallId: 'c-ptc-older', subCallId: 'c-view-paged', name: 'show_view', arguments: { title: 'Earlier view', view: {} }, content: [{ type: 'text', text: 'The view is on screen.' }], isError: false } } },
      { type: 'event', event: { type: 'step/end', seq: 13, time: 1012, data: { turn: 2, step: 1 } } },
      { type: 'event', event: { type: 'turn/end', seq: 14, time: 1013, data: { turn: 2, reason: { kind: 'completed' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const roster = {
    exchangeTurns: { writer: [2] },
    closedCards: {
      writer: {
        'c-ask-closed': 'dismissed',
        'c-view-closed': 'dismissed',
        'c-view-paged': 'replied',
      },
    },
  }
  const rows = buildSessionRows(log, { roster, sessionId: 'writer' })
  const toolRows = rows.filter(r => r.kind === 'tool')
  assert.deepEqual(plain(toolRows.map(r => r.block.callId)), ['c-ask-closed', 'c-view-closed', 'c-view-paged'])
  for (const row of toolRows) {
    assert.equal(row.block.phase, 'result', `${row.block.callId} must settle as result`)
    assert.equal(row.block.isError, false, `${row.block.callId} must not be marked INTERRUPTED_ERROR on step/turn end`)
  }
})

test('createTeam rescues unsubmitted question drafts on external question removal and avoids double roster.set on revision change', async () => {
  let stateCalls = 0
  let rosterRenders = 0
  let intervalFn = null
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
          rooms: [],
          prefs: {},
          questions: { b1: { id: 'q1', callId: 'c1', question: 'Thoughts?' } },
          speech: false,
        }
      }
      return {
        revision: 2,
        modelsKey: 'm1',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
        rooms: [],
        prefs: {},
        questions: {},
        speech: true,
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => {
      rosterRenders += 1
      const roster = team.hooks.useRoster(s => s)
      const rescued = team.hooks.useRescuedDrafts(s => s)
      return react.createElement('div', { roster, rescued })
    }
    const probe = mount(Probe, {})
    probe.render()
    rosterRenders = 0

    // User types a custom answer into question q1 before the question is superseded/cancelled.
    team.actions.noteQuestionDraft({ kind: 'ask_user', id: 'q1', sessionId: 'b1', text: 'My half-typed custom answer' })
    assert.equal(team.actions.readQuestionDraft('ask_user', 'q1'), 'My half-typed custom answer')

    // Next poll advances revision (q1 disappears) AND changes live field `speech`.
    intervalFn()
    await tick()
    await tick()
    const props = probe.render().props
    assert.equal(plain(props.rescued).b1, 'My half-typed custom answer', 'question draft is rescued when question vanishes externally')
    assert.equal(plain(props.roster).revision, 2)
    assert.equal(plain(props.roster).speech, true)
    assert.equal(rosterRenders, 1, 'revision change with live field update must commit roster once')

    team.actions.consumeRescuedDraft('b1', 'b1', 'My half-typed custom answer')
    assert.equal(plain(probe.render().props.rescued).b1, undefined)
    probe.unmount()
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

async function agentTitleFixture(t, initialRows) {
  const previousStorage = sandbox.localStorage
  const previousSetInterval = sandbox.setInterval
  const previousClearInterval = sandbox.clearInterval
  const storage = new Map()
  sandbox.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: key => { storage.delete(key) },
  }
  let interval
  sandbox.setInterval = callback => { interval = callback; return 1 }
  sandbox.clearInterval = () => {}
  let stateReads = 0
  let readRows = async () => initialRows
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      if (stateReads++ > 0) return { revision: 1, modelsKey: 'titles', unchanged: true }
      return {
        revision: 1, modelsKey: 'titles', bots: [], rooms: [], prefs: {},
        agents: [{ id: 'agent', name: 'MoMo agent', sessions: ['title-one', 'title-two'] }],
      }
    }
    if (endpoint === 'engine-classic-sessions') return { sessions: await readRows(), workspaces: [] }
    return {}
  }
  const team = createTeam()
  const stop = team.start()
  const Chrome = () => {
    const sessionId = team.hooks.useShown(value => value)
    const roster = team.hooks.useRoster(value => value)
    return react.createElement('div', { sessions: team.hooks.useSessions(value => value), shown: sessionId, ui: team.hooks.useUi(value => value) },
      react.createElement(ClassicSidebar, { ...team.hooks, actions: team.actions, wide: true }),
      react.createElement(ClassicHeader, { ...team.hooks, actions: team.actions, sessionId, agent: roster.agents?.[0] }))
  }
  const chrome = mount(Chrome, {})
  t.after(() => {
    chrome.unmount()
    stop()
    sandbox.localStorage = previousStorage
    sandbox.setInterval = previousSetInterval
    sandbox.clearInterval = previousClearInterval
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  })
  await tick()
  await tick()
  team.actions.openAgentSession('title-one')
  return {
    team,
    render: () => chrome.render(),
    poll: () => interval(),
    metadata: read => { readRows = read },
    feed: fetchCtrl.streams.find(stream => stream.url === 'api/bot/feed'),
  }
}

test('the Agent summary more menu preserves capabilities, forge and jobs in an empty session', async t => {
  const fixture = await agentTitleFixture(t, [{ id: 'title-one', title: '', blank: true }])
  assert.equal(all(fixture.render(), node => node.type === 'button' && node.props?.['aria-label'] === 'Current capabilities').length, 0)
  let dismissed = 0
  const dock = mount(AgentSummaryDock, { id: 'summary', open: true, sessionId: 'title-one', actions: fixture.team.actions, onClose() { dismissed++ } })
  const openMore = () => {
    const tree = dock.render()
    all(tree, node => node.props?.id === 'summary')[0].props.ref.current = { ownerDocument: sandbox.document }
    const more = all(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'More')[0]
    more.props.ref.current = { getBoundingClientRect: () => ({ left: 750, right: 778, top: 80, bottom: 108, width: 28 }) }
    more.props.onClick()
    dock.render()
    const items = all(dock.render(), node => node.props?.role === 'menuitem')
    return Object.fromEntries(items.map(item => [textOf(item), item.props.onClick]))
  }
  try {
    const menu = openMore()
    assert.deepEqual(Object.keys(menu), ['Current capabilities', 'Change requests and worktrees', 'Background jobs'])
    menu['Current capabilities']()
    const ui = fixture.render().props.ui
    assert.equal(ui.settings.page, 'capabilities')
    assert.equal(ui.settings.id, 'title-one')
    assert.equal(dismissed, 1)
    fixture.team.actions.closeSettings()
    openMore()['Change requests and worktrees']()
    assert.equal(fixture.render().props.ui.rightPanel.tab, 'forge')
    assert.equal(dismissed, 2)
    openMore()['Background jobs']()
    const jobs = dock.render()
    assert.equal(all(jobs, node => node.type === 'h2').some(node => textOf(node) === 'Background jobs'), true)
    assert.equal(dismissed, 2, 'jobs stay inside the summary')
  } finally {
    dock.unmount()
  }
})

test('the Agent summary shows delegation details for the selected conversation only', () => {
  const work = (id, sessionId, status, extra = {}) => ({
    id, status, workRef: id, targetName: 'Writer', targetBotId: 'writer', revision: 1,
    requester: { kind: 'agent', sessionId, displayName: 'MoMo agent' }, ...extra,
  })
  let workState = { agentDelegations: [
    work('W1', 'root', 'done', { result: 'Saved the draft.' }),
    work('W2', 'root', 'waiting', { canAnswer: true, pendingQuestion: 'Which format?', updatedAt: 10 }),
    work('W3', 'other', 'done', { result: 'Other conversation result.' }),
  ] }
  const props = {
    id: 'summary', open: true, sessionId: 'root', readOnly: true, actions: {}, onClose() {},
    useWork: pick => pick(workState),
  }
  const dock = mount(AgentSummaryDock, props)
  const entry = tree => all(tree, node => node.type === 'button' && node.props?.title === 'Team delegations')[0]
  try {
    dock.render()
    const overview = dock.render()
    const row = entry(overview)
    assert.ok(row)
    assert.equal(textOf(row), 'Team delegations2')
    let focused = false
    const ownerDocument = {
      activeElement: { id: row.props.id, isConnected: false },
      getElementById: id => id === row.props.id ? { focus() { focused = true } } : null,
    }
    all(overview, node => node.props?.id === 'summary')[0].props.ref.current = { ownerDocument }
    row.props.onClick()
    const details = dock.render()
    const cards = all(details, node => node.props?.['data-agent-work'])
    assert.deepEqual(cards.map(node => node.props['data-agent-work']), ['W2', 'W1'])
    assert.match(textOf(cards[0]), /Which format\?/)
    assert.equal(all(cards[0], node => node.type === 'textarea')[0].props.disabled, true)
    assert.match(textOf(cards[1]), /Completed.*Saved the draft/)
    all(details, node => node.props?.['aria-label'] === 'Back to summary')[0].props.onClick()
    entry(dock.render()).props.onClick()
    assert.equal(focused, true, 'returning restores focus to the remounted delegation entry')
    dock.render()

    workState = { agentDelegations: [work('W3', 'other', 'done')] }
    dock.render()
    const empty = dock.render()
    assert.equal(entry(empty), undefined)
    assert.deepEqual(all(empty, node => node.props?.['data-agent-work']), [])
    assert.equal(all(empty, node => node.type === 'h2').map(textOf)[0], 'Session summary')
  } finally {
    dock.unmount()
  }
})

test('Agent title catch-up updates the sidebar and header when the Bot team revision stays unchanged', async t => {
  const fixture = await agentTitleFixture(t, [{ id: 'title-one', title: '', blank: true }])
  assert.equal(all(fixture.render(), node => node.props?.className === 'dsb-classic-title').some(node => textOf(node) === 'New session'), true)
  fixture.metadata(async () => [{ id: 'title-one', title: 'Explain the project', blank: false }])
  fixture.poll()
  await tick()
  await tick()
  const tree = fixture.render()
  const row = all(tree, node => node.props?.['data-session-id'] === 'title-one')[0]
  assert.equal(textOf(all(row, node => node.props?.className === 'dsb-classic-title')[0]), 'Explain the project')
  assert.equal(textOf(all(tree, node => node.props?.className === 'dsb-classic-bar-title')[0]), 'Explain the project')
  assert.equal(tree.props.sessions.byId['title-one'].blank, false)
})

test('Agent live titles update background sessions and survive stale events and an older metadata response', async t => {
  const fixture = await agentTitleFixture(t, [
    { id: 'title-one', title: '', blank: true },
    { id: 'title-two', title: 'Other conversation', blank: false },
  ])
  fixture.team.actions.openAgentSession('title-two')
  let release
  const pending = new Promise(resolve => { release = resolve })
  fixture.metadata(() => pending)
  const refresh = fixture.team.actions.refreshClassicSessions()
  t.after(() => release([]))
  await tick()
  fixture.feed.push('title', { sessionId: 'title-one', title: 'Review the code', source: { kind: 'provider' }, seq: 9 })
  await tick()
  assert.equal(fixture.render().props.sessions.byId['title-one'].title, 'Review the code')
  release([{ id: 'title-one', title: 'Earlier fallback', blank: true }])
  await refresh
  fixture.feed.push('title', { sessionId: 'title-one', title: 'Earlier fallback', source: { kind: 'fallback' }, seq: 8 })
  fixture.feed.push('title', { sessionId: 'foreign-session', title: 'Foreign title', seq: 20 })
  await tick()
  const tree = fixture.render()
  assert.equal(tree.props.sessions.byId['title-one'].title, 'Review the code')
  assert.equal(tree.props.sessions.byId['title-one'].blank, false)
  assert.equal(tree.props.sessions.byId['foreign-session'], undefined)
  assert.equal(tree.props.shown, 'title-two')
  assert.equal(textOf(all(tree, node => node.props?.className === 'dsb-classic-bar-title')[0]), 'Other conversation')
})

test('Agent session follow synchronizes opening title projections and committed title events into shared chrome', async t => {
  const fixture = await agentTitleFixture(t, [
    { id: 'title-one', title: '', blank: true },
    { id: 'title-two', title: '', blank: true },
  ])
  const chat = mount(Chat, { sessionId: 'title-one', team: fixture.team })
  t.after(() => chat.unmount())
  chat.render()
  await tick()
  const firstStream = fetchCtrl.streams.find(stream => String(stream.url).includes('id=title-one'))
  firstStream.push('frame', {
    type: 'snapshot', header: { id: 'title-one' }, cursor: 5, hasMore: false, records: [],
    projections: { asOfSeq: 5, values: { title: 'Recovered title' } },
  })
  await tick()
  assert.equal(fixture.render().props.sessions.byId['title-one'].title, 'Recovered title')
  firstStream.push('frame', { type: 'event', event: {
    type: 'session/title', seq: 6, time: 2000, data: { title: 'Refined title', source: { kind: 'provider' }, messageSeqs: [1] },
  } })
  await tick()
  assert.equal(textOf(all(fixture.render(), node => node.props?.className === 'dsb-classic-bar-title')[0]), 'Refined title')
  fixture.feed.push('title', { sessionId: 'title-one', title: 'Old opening title', seq: 4 })
  await tick()
  assert.equal(fixture.render().props.sessions.byId['title-one'].title, 'Refined title')

  fixture.team.actions.openAgentSession('title-two')
  chat.render({ sessionId: 'title-two', team: fixture.team })
  firstStream.push('frame', { type: 'event', event: {
    type: 'session/title', seq: 7, time: 3000, data: { title: 'Late previous session', source: { kind: 'provider' }, messageSeqs: [1] },
  } })
  await tick()
  assert.equal(fixture.render().props.sessions.byId['title-two'].title, '')
  assert.equal(fixture.render().props.sessions.byId['title-one'].title, 'Refined title')
})

test('An accepted Agent title remains visible when metadata still marks its empty transcript as blank', async t => {
  const fixture = await agentTitleFixture(t, [{ id: 'title-one', title: 'My named conversation', blank: true }])
  const tree = fixture.render()
  const row = all(tree, node => node.props?.['data-session-id'] === 'title-one')[0]
  assert.equal(textOf(all(row, node => node.props?.className === 'dsb-classic-title')[0]), 'My named conversation')
  assert.equal(textOf(all(tree, node => node.props?.className === 'dsb-classic-bar-title')[0]), 'My named conversation')
})

test('buildSessionRows keeps committed row objects identical across 50 stream chunks and rebuilds only on real changes', () => {
  // A committed history of two turns, then one active attempt streaming text chunks.
  const history = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 6,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'first question' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'first answer' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 1100, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: 6, time: 1101, data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'second question' }] } } },
    ],
  }
  const roster = { bots: [], byId: {}, roomsById: {}, prefs: {}, exchangeTurns: {} }
  let log = applyFrame(emptyLog(), history).log
  const committedCount = buildSessionRows(log, { roster, sessionId: 's1' }).length

  const start = { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 2, step: 1, startedAfterSeq: 6 } }
  log = applyFrame(log, start).log
  let revision = 1
  let index = 0
  const chunkFrame = (chunk) => {
    revision += 1
    const frame = { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision, index, time: 2000 + revision, chunk } }
    index += 1
    return frame
  }

  // 50 text chunks of one growing text block (block-start once, then deltas). The
  // writing row only appears once real text exists, so the baseline builds after word0.
  log = applyFrame(log, chunkFrame({ type: 'block-start', index: 0, blockType: 'text' })).log
  assert.equal(buildSessionRows(log, { roster, sessionId: 's1' }).length, committedCount, 'an empty text block renders no writing row yet')
  log = applyFrame(log, chunkFrame({ type: 'text-delta', index: 0, text: 'word0 ' })).log
  const first = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.equal(first.length, committedCount + 1, 'the live writing row trails the committed rows')
  const committed = first.slice(0, committedCount)
  let live = first.at(-1)
  assert.equal(live.streaming, true)
  assert.equal(live.key, 'writing:att-1')

  let drift = 0
  for (let piece = 1; piece < 50; piece += 1) {
    log = applyFrame(log, chunkFrame({ type: 'text-delta', index: 0, text: `word${piece} ` })).log
    const rows = buildSessionRows(log, { roster, sessionId: 's1' })
    assert.equal(rows.length, committedCount + 1)
    for (let at = 0; at < committedCount; at += 1) {
      if (rows[at] !== committed[at]) drift += 1
    }
    const current = rows.at(-1)
    if (piece === 1) {
      // The writing row itself is rebuilt per chunk; only the committed rows hold still.
      assert.notEqual(current, live)
    }
    live = current
  }
  assert.equal(drift, 0, 'every committed row object is identical across all 50 chunks')
  assert.match(live.texts[0], /word48/, 'the live row carries the whole streamed text')

  // The same rows again when the exact same log builds twice (cache hit even with no new frame).
  const again = buildSessionRows(log, { roster, sessionId: 's1' })
  for (let at = 0; at < committedCount; at += 1) assert.equal(again[at], committed[at])

  // A new events array (a real event lands) rebuilds the committed rows.
  const seq7 = { type: 'event', event: { type: 'assistant/message', seq: 7, time: 1200, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: live.texts[0] }] } } } }
  log = applyFrame(log, seq7).log
  const settled = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.notEqual(settled[2], committed[2], 'a new events array invalidates the committed cache')
  assert.equal(settled.filter(row => row.kind === 'assistant').at(-1).streaming, false, 'the settled message replaces the live row')

  // The cache validates on the options: a different roster or session id never reuses rows.
  const otherRoster = { ...roster, exchangeTurns: { s1: [2] } }
  const hiddenRows = buildSessionRows(log, { roster: otherRoster, sessionId: 's1' })
  assert.equal(hiddenRows.some(row => row.kind === 'assistant' && row.turn === 2), false, 'hidden exchange turn rows vanish under a changed roster')
  assert.equal(hiddenRows.length, settled.length - 1, 'only the hidden assistant row drops out')
  const otherSession = buildSessionRows(log, { roster, sessionId: 'elsewhere' })
  assert.equal(otherSession.length, settled.length, 'another session id builds fresh rows')
  for (let at = 0; at < committedCount; at += 1) assert.notEqual(otherSession[at], committed[at], 'rows differ under another session id')
  // ...and the original cache entry still serves the original caller afterwards.
  const backAgain = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.equal(backAgain[0], settled[0], 'the original entry survives foreign lookups')
})

test('createTeam followWork marks activeRooms running before member turns start and clears once idle', async () => {
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  let pollStep = 0
  let intervalFn = null
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint !== 'state') return {}
    pollStep += 1
    if (pollStep === 1) {
      return {
        revision: 1,
        liveKey: 'ar-1',
        bots: [{ id: 'b1', name: 'Bot', sessionId: 'b1' }],
        rooms: [{ id: 'r1', name: 'Group', sessionId: 'r1', members: ['b1'] }],
        work: { bots: {}, rooms: {}, activeRooms: ['r1'], approvals: [] },
      }
    }
    return {
      revision: 1,
      unchanged: true,
      liveKey: 'ar-2',
      work: { bots: {}, rooms: {}, activeRooms: [], approvals: [] },
    }
  }
  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    assert.equal(team.snapshots.status().get('r1')?.running, true, 'active round with empty member work must mark group running')
    intervalFn()
    await tick()
    await tick()
    assert.equal(team.snapshots.status().get('r1')?.running, false, 'idle/paused group must clear running')
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('SessionTranscript hides non-Bot/MCP tool cards and compaction in Bot DM mode while keeping them in Classic Agent mode', () => {
  const T0 = 1_700_000_000_000
  const T_LATER = T0 + 45 * 60 * 1000
  const snapshot = {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 16,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'check github issues' }] } } },
      // Compaction checkpoint + settled MCP/shell/custom/orphan tools sitting 45m after the user message.
      { type: 'event', event: { type: 'compaction/summary', seq: 2, time: T_LATER - 5000, data: { compactionId: 'cmp-1', summary: 'Condensed context.', shadowedItemCount: 8 } } },
      { type: 'event', event: { type: 'user/message', seq: 3, time: T_LATER - 4000, surfaceOp: 'replace', data: { source: { kind: 'compact-checkpoint', compactionId: 'cmp-1', itemCount: 8 }, content: [{ type: 'text', text: 'checkpoint' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 4, time: T_LATER, data: { turn: 1 } } },
      { type: 'event', event: { type: 'tool/call', seq: 5, time: T_LATER + 100, data: { turn: 1, step: 1, callId: 'mcp-1', name: 'mcp__github__search_issues', arguments: '{"query":"bot_remember"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 6, time: T_LATER + 200, data: { turn: 1, step: 1, message: { toolCallId: 'mcp-1', isError: true, content: [{ type: 'text', text: 'Error' }] } } } },
      { type: 'event', event: { type: 'tool/call', seq: 7, time: T_LATER + 300, data: { turn: 1, step: 1, callId: 'prep-1', name: 'prepare_ds_bot_issue', arguments: '{"title":"bug"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: T_LATER + 400, data: { turn: 1, step: 1, message: { toolCallId: 'prep-1', isError: false, content: [{ type: 'text', text: 'drafted' }] } } } },
      // Orphan tool/result whose tool/call fell before the page window.
      { type: 'event', event: { type: 'tool/result', seq: 9, time: T_LATER + 500, data: { turn: 1, step: 1, message: { toolCallId: 'orphan-1', isError: false, content: [{ type: 'text', text: 'stale' }] } } } },
      // PTC run_code dispatching BOTH a hidden MCP tool AND a visible Bot tool (`ask_user`).
      { type: 'event', event: { type: 'tool/call', seq: 10, time: T_LATER + 600, data: { turn: 1, step: 2, callId: 'ptc-mix', name: 'run_code', arguments: '{"code":"..."}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 11, time: T_LATER + 610, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-mcp', name: 'mcp__github__get_me', arguments: '{}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: T_LATER + 620, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-mcp', name: 'mcp__github__get_me', isError: false, content: [] } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 13, time: T_LATER + 630, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-ask', name: 'ask_user', arguments: '{"question":"Submit?"}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 14, time: T_LATER + 640, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-ask', name: 'ask_user', isError: false, content: [] } } },
      { type: 'event', event: { type: 'tool/result', seq: 15, time: T_LATER + 650, data: { turn: 1, step: 2, message: { toolCallId: 'ptc-mix', isError: false, content: [{ type: 'text', text: 'ok' }] } } } },
      { type: 'event', event: { type: 'assistant/message', seq: 16, time: T_LATER + 700, data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'Draft ready.' }] } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const bot = { id: 'b1', name: 'Chief', color: 'blue' }
  const roster = {
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    prefs: { layout: 'flat' },
    exchangeTurns: {},
  }

  // Bot DM mode (classic: false): no raw tool cards, no compaction pill, no run_code wrapper,
  // flat SpeakerHead still lands on the assistant reply (not stolen by hidden tools), and ask_user renders via ToolCell.
  const botInst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot,
    roster,
    actions: {},
    classic: false,
  })
  try {
    const tree = botInst.render()
    const rendered = textOf(tree)
    assert.equal(all(tree, n => n.props?.className === 'dsb-tool').length, 0, 'Bot DM renders zero raw GenericToolCards')
    assert.equal(all(tree, n => n.props?.className === 'dsb-compaction').length, 0, 'Bot DM hides compaction checkpoints')
    assert.doesNotMatch(rendered, /mcp__github__search_issues|prepare_ds_bot_issue|mcp__github__get_me|run_code|orphan-1|compacted/)
    assert.equal(all(tree, n => n.type === 'bot-tool-cell' && n.props?.toolName === 'ask_user').length, 1, 'PTC nested Bot tool still renders via ToolCell')
    assert.equal(all(tree, n => n.props?.className === 'bt-group-name').length, 1, 'flat-layout SpeakerHead renders once on the assistant reply')
    assert.match(rendered, /Draft ready\./)
    // Time separators: 1 before user message (T0) + 1 before the first visible row after 45m gap (ptc-mix with ask_user).
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 2, 'hidden compaction and non-Bot tools do not add extra time separators')
  } finally {
    botInst.unmount()
  }

  // Classic Agent mode (classic: true): retains full developer tool cards and compaction checkpoints.
  const classicInst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot: undefined,
    roster,
    actions: {},
    classic: true,
  })
  try {
    const tree = classicInst.render()
    const rendered = textOf(tree)
    assert.equal(all(tree, n => n.props?.className === 'dsb-compaction').length, 1, 'Classic Agent keeps compaction checkpoints')
    assert.ok(all(tree, n => n.props?.className === 'dsb-tool').length >= 4, 'Classic Agent renders raw tool cards')
    assert.match(rendered, /mcp__github__search_issues/)
    assert.match(rendered, /prepare_ds_bot_issue/)
    assert.match(rendered, /run_code/)
  } finally {
    classicInst.unmount()
  }
})

test('SessionTranscript reply watermark ignores Load earlier prepends and only notifies on live tail replies', () => {
  const msg = (seq, text = 'reply') => ({ kind: 'assistant', seq, texts: [text] })

  // Pure helper contract: initial snapshot establishes baseline with 0 arrivals;
  // prepending older rows (seq <= maxSeq) reports 0; live tail row (seq > maxSeq) reports +1.
  const pre = advanceReplyWatermark({ sessionId: null, maxSeq: null }, 's1', false, [])
  assert.equal(pre.added, 0)
  const init = advanceReplyWatermark(pre.next, 's1', true, [msg(10), msg(20)])
  assert.equal(init.added, 0)
  assert.equal(init.next.maxSeq, 20)
  const paged = advanceReplyWatermark(init.next, 's1', true, [msg(2), msg(4), msg(10), msg(20)])
  assert.equal(paged.added, 0)
  const live = advanceReplyWatermark(paged.next, 's1', true, [msg(2), msg(4), msg(10), msg(20), msg(25)])
  assert.equal(live.added, 1)
  assert.equal(live.next.maxSeq, 25)

  // Real SessionTranscript lifecycle with addPage (Load earlier) + applyFrame (live tail arrival)
  const bot = { id: 'b1', name: 'Helper', sessionId: 'b1', parts: [] }
  const roster = { bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, prefs: {} }
  const arrivals = []
  const actions = { noteReplyArrival: (sid, delta) => arrivals.push([sid, delta]) }

  let { log } = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 11,
    hasMore: true,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 10, time: 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 11, time: 2100, data: { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'initial reply' }] } } } },
    ],
  })
  const inst = mount(SessionTranscript, { log, sessionId: 'b1', bot, roster, actions, classic: false })
  try {
    inst.render()
    assert.deepEqual(arrivals, [], 'opening snapshot must not report new arrivals')

    // Prepend an earlier history page (seq 1..2 < 11) via addPage (Load earlier)
    log = addPage(log, {
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'older q' }] } } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, time: 1100, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'older reply' }] } } } },
      ],
    })
    inst.render({ log, sessionId: 'b1', bot, roster, actions, classic: false })
    assert.deepEqual(arrivals, [], 'Load earlier prepended replies must NOT trigger new-message arrivals')

    // Live reply arrives at the tail (seq 12 > 11)
    ;({ log } = applyFrame(log, {
      type: 'event',
      event: { type: 'assistant/message', seq: 12, time: 3000, data: { turn: 6, step: 1, message: { content: [{ type: 'text', text: 'live reply' }] } } },
    }))
    inst.render({ log, sessionId: 'b1', bot, roster, actions, classic: false })
    assert.deepEqual(arrivals, [['b1', 1]], 'live tail reply must report exactly +1 arrival')
  } finally {
    inst.unmount()
  }
})

test('W3 gap-fill backfill, historyReloaded full reload, and resume snapshot replay do not inflate replyCount', async () => {
  fetchCtrl.reset()
  const origCall = sandbox.__testCall
  const asst = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 100, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })
  const user = (seq, text) => ({ type: 'user/message', seq, time: seq * 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })

  let gapMode = 'bridge'
  sandbox.__testCall = async (name, body) => {
    if (name === 'session-page' && body.beforeSeq === 13) {
      if (gapMode === 'fail') throw new Error('gap page failed')
      return { records: [11, 12].map(seq => ({ type: 'event', event: asst(seq, `backfilled gap ${seq}`) })), hasMore: true }
    }
    return { records: [], hasMore: false }
  }

  const bot = { id: 'b1', name: 'Helper', sessionId: 'b1', parts: [] }
  const roster = {
    ready: true,
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
    prefs: {},
  }
  let replyCount = 0
  const arrivals = []
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      noteCards() {},
      noteTurnTime() {},
      noteReplyArrival: (sid, delta) => {
        arrivals.push([sid, delta])
        replyCount += delta
      },
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useCards: select => select({}),
      useHeldCards: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }

  const inst = mount(Chat, { sessionId: 'b1', team })
  try {
    inst.render()
    await tick()

    // 1. Opening snapshot (seq 6..10) establishes baseline with 0 arrivals.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [6, 7, 8, 9, 10].map(seq => ({ type: 'event', event: asst(seq, `init ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 0, 'opening snapshot must not increase replyCount')

    // 2. bot/stale resync with forward gap where opening has ONLY user events (seq 13..15)
    //    and fillGap asynchronously backfills older assistant events (seq 11..12).
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale cursor' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 15, hasMore: true,
      records: [13, 14, 15].map(seq => ({ type: 'event', event: user(seq, `u ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    await tick()
    inst.render()
    assert.equal(replyCount, 0, 'resync snapshot and fillGap backfilled assistant rows must not increase replyCount')

    // 3. A genuine live tail reply after gap fill (seq 16) DOES increase replyCount by +1.
    fetchCtrl.latest().push('frame', { type: 'event', event: asst(16, 'live after gap') })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'live tail reply after gap fill must increment replyCount by 1')

    // 4. Reconnect snapshot replay covering already-seen seqs (14..16) must not double-count.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 16, hasMore: true,
      records: [14, 15, 16].map(seq => ({ type: 'event', event: asst(seq, `replay ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'reconnect snapshot replay must not increase replyCount')

    // 5. bot/stale with failed fillGap -> fallbackToOpening sets historyReloaded: true (must not increase replyCount).
    gapMode = 'fail'
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale again' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 22, hasMore: true,
      records: [20, 21, 22].map(seq => ({ type: 'event', event: asst(seq, `reloaded ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'historyReloaded fallbackToOpening must not increase replyCount')

    // 6. bot/stale with rewound cursor (cursor 4 < 22, historyReloaded: true) resets watermark cleanly without increasing replyCount,
    //    and a subsequent live reply (seq 5) after the rewind IS counted once.
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'rewound' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 4, hasMore: false,
      records: [2, 3, 4].map(seq => ({ type: 'event', event: asst(seq, `rewound ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'rewound historyReloaded snapshot must not increase replyCount')

    fetchCtrl.latest().push('frame', { type: 'event', event: asst(5, 'live after rewind') })
    await tick()
    inst.render()
    assert.equal(replyCount, 2, 'live tail reply after rewind must still increment replyCount by 1')
    assert.deepEqual(arrivals, [['b1', 1], ['b1', 1]])
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow applies authoritative snapshot over buffered gapped assistant-stream frame and clears pending buffer on retry, read-only refresh, and end', () => {
  const prevRaf = sandbox.requestAnimationFrame
  const prevCancelRaf = sandbox.cancelAnimationFrame
  let nextRafId = 1
  const rafQueue = new Map()
  sandbox.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQueue.set(id, cb); return id }
  sandbox.cancelAnimationFrame = (id) => { rafQueue.delete(id) }

  let emitFollow = null
  let reopens = 0
  const openFollow = (_opts, onEvent) => {
    emitFollow = onEvent
    return { close() {}, reopen() { reopens += 1 } }
  }
  const feedListeners = new Set()
  const feed = { on: fn => { feedListeners.add(fn); return () => feedListeners.delete(fn) } }
  const emitFeed = (ev, data) => { for (const fn of feedListeners) fn(ev, data) }

  let view
  const Probe = ({ readOnly = false, updatedAt = 100 }) => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, openFollow, feed, readOnly, readOnlyUpdatedAt: updatedAt })
    return null
  }
  const inst = mount(Probe, { readOnly: false, updatedAt: 100 })
  try {
    inst.render({ readOnly: false, updatedAt: 100 })
    // 1. Initial snapshot (cursor: 1, 1 event, streamRevision: 1).
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 1,
      hasMore: false,
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } }],
      assistantStream: { revision: 1 },
    })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.cursor, 1)
    assert.equal(view.log.events.length, 1)

    // 2. Buffer a gapped assistant-stream frame (revision: 99) before rAF fires, then deliver
    //    a fresh authoritative snapshot (cursor: 5, 2 events). Snapshot MUST win without extra reopen.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'old-att', revision: 99, index: 0, time: 150, chunk: { type: 'text-delta', index: 0, text: 'stale' } },
    })
    assert.equal(rafQueue.size, 1, 'gapped stream frame scheduled a flush')
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 5,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
        { type: 'event', event: { type: 'assistant/message', seq: 5, time: 200, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'fresh' }] } } } },
      ],
      assistantStream: { revision: 5 },
    })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.cursor, 5, 'authoritative snapshot must not be dropped behind a buffered gapped stream frame')
    assert.equal(view.log.events.length, 2)
    assert.equal(reopens, 0, 'authoritative snapshot must not trigger a spurious reopen')
    assert.equal(rafQueue.size, 0, 'snapshot cancels scheduled stream flush')

    // 3. retry() must cancel scheduled flush and discard stale buffered assistant-stream frames.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-retry', revision: 6, turn: 2, step: 1, startedAfterSeq: 5 },
    })
    assert.equal(rafQueue.size, 1)
    view.retry()
    assert.equal(reopens, 1)
    assert.equal(rafQueue.size, 0, 'retry() must cancel pending rAF')
    // A subsequent event must not replay the discarded stale-retry stream start.
    emitFollow('frame', { type: 'event', event: { type: 'turn/start', seq: 6, time: 210, data: { turn: 2 } } })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.writing, null, 'stale buffered stream frame before retry() must not leak after retry')

    // 4. event === 'end' must cancel scheduled flush and discard stale buffered assistant-stream frames.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-end', revision: 7, turn: 2, step: 1, startedAfterSeq: 6 },
    })
    assert.equal(rafQueue.size, 1)
    emitFollow('end', {})
    assert.equal(rafQueue.size, 0, 'event: end must cancel pending rAF')
    emitFollow('frame', { type: 'event', event: { type: 'turn/end', seq: 7, time: 220, data: { turn: 2, reason: { kind: 'done' } } } })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.writing, null, 'stale buffered stream frame before end must not replay')

    // 5. Read-only feed revision and updatedAt refreshes must cancel pending rAF and discard buffered frames.
    inst.render({ readOnly: true, updatedAt: 100 })
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-ro-1', revision: 8, turn: 3, step: 1, startedAfterSeq: 7 },
    })
    assert.equal(rafQueue.size, 1)
    emitFeed('revision', { revision: 2 })
    assert.equal(reopens, 2)
    assert.equal(rafQueue.size, 0, 'read-only feed revision reopen must cancel pending rAF')

    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-ro-2', revision: 9, turn: 3, step: 1, startedAfterSeq: 7 },
    })
    assert.equal(rafQueue.size, 1)
    inst.render({ readOnly: true, updatedAt: 200 })
    assert.equal(reopens, 3)
    assert.equal(rafQueue.size, 0, 'read-only updatedAt reopen must cancel pending rAF')
  } finally {
    inst.unmount()
    sandbox.requestAnimationFrame = prevRaf
    sandbox.cancelAnimationFrame = prevCancelRaf
  }
})

test('useSessionFollow flushes buffered stream frames via fallback timer while hidden/occluded and flushes immediately on visibilitychange', () => {
  const prevRaf = sandbox.requestAnimationFrame
  const prevCancelRaf = sandbox.cancelAnimationFrame
  const prevSetTimeout = sandbox.setTimeout
  const prevClearTimeout = sandbox.clearTimeout
  const prevDocHidden = sandbox.document.hidden
  const prevDocAdd = sandbox.document.addEventListener
  const prevDocRemove = sandbox.document.removeEventListener

  let nextRafId = 1
  const rafQueue = new Map()
  // Suspended rAF: callbacks are queued but never fire automatically (hidden/minimized/occluded window).
  sandbox.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQueue.set(id, cb); return id }
  sandbox.cancelAnimationFrame = (id) => { rafQueue.delete(id) }

  let nextTimerId = 1
  const timers = new Map()
  sandbox.setTimeout = (cb, ms) => { const id = nextTimerId++; timers.set(id, { cb, ms }); return id }
  sandbox.clearTimeout = (id) => { timers.delete(id) }

  const visListeners = new Set()
  sandbox.document.hidden = true
  sandbox.document.addEventListener = (type, fn) => { if (type === 'visibilitychange') visListeners.add(fn) }
  sandbox.document.removeEventListener = (type, fn) => { if (type === 'visibilitychange') visListeners.delete(fn) }

  let emitFollow = null
  let reopens = 0
  const openFollow = (_opts, onEvent) => {
    emitFollow = onEvent
    return { close() {}, reopen() { reopens += 1 } }
  }

  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, openFollow })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 1,
      hasMore: false,
      records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } }],
      assistantStream: { revision: 0 },
    })
    inst.render()

    // 1. While document.hidden === true and rAF is suspended, stream frames schedule a bounded fallback timer.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'bg-1', revision: 1, turn: 1, step: 1, startedAfterSeq: 1 } })
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 2, index: 0, time: 110, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 3, index: 1, time: 111, chunk: { type: 'text-delta', index: 0, text: 'bg-token' } } })
    assert.equal(timers.size, 1, 'hidden stream must schedule a single bounded fallback timer')
    assert.equal(rafQueue.size, 0, 'hidden stream should not rely on suspended rAF')

    // Firing the fallback timer commits the buffered frames without rAF ever running.
    const [[tId, tEntry]] = [...timers.entries()]
    timers.delete(tId)
    tEntry.cb()
    inst.render()
    assert.ok(view.log.writing, 'fallback timer must commit buffered background stream frames')
    assert.equal(view.log.streamRevision, 3)

    // 2. When becoming visible, visibilitychange flushes pending frames immediately and cancels the timer.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 4, index: 2, time: 112, chunk: { type: 'text-delta', index: 0, text: '-resumed' } } })
    assert.equal(timers.size, 1)
    sandbox.document.hidden = false
    for (const fn of visListeners) fn()
    inst.render()
    assert.equal(view.log.streamRevision, 4, 'visibilitychange must flush pending stream frames immediately on becoming visible')
    assert.equal(timers.size, 0, 'visibilitychange flush must cancel pending fallback timer')

    // 3. While document.hidden === false but window is occluded (rAF suspended), fallback timer still
    //    fires to detect gaps and flush frames, while normal foreground rAF cancels the timer on frame tick.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 99, index: 99, time: 120, chunk: { type: 'text-delta', index: 0, text: 'gap' } } })
    assert.equal(rafQueue.size, 1, 'visible window schedules rAF')
    assert.equal(timers.size, 1, 'visible window also arms fallback timer for macOS occlusion')
    const [[occId, occEntry]] = [...timers.entries()]
    timers.delete(occId)
    occEntry.cb()
    assert.equal(reopens, 1, 'fallback timer detects stream gap and triggers reopen even when rAF is suspended')
    assert.equal(rafQueue.size, 0, 'fallback flush cancels suspended rAF')
  } finally {
    inst.unmount()
    sandbox.requestAnimationFrame = prevRaf
    sandbox.cancelAnimationFrame = prevCancelRaf
    sandbox.setTimeout = prevSetTimeout
    sandbox.clearTimeout = prevClearTimeout
    if (prevDocHidden === undefined) delete sandbox.document.hidden
    else sandbox.document.hidden = prevDocHidden
    sandbox.document.addEventListener = prevDocAdd
    sandbox.document.removeEventListener = prevDocRemove
  }
})

test('Chat hands off direct steer from the optimistic row to host-authoritative unread steering row with zero duplication', async () => {
  fetchCtrl.reset()
  const sentCalls = []
  const bot = { id: 'b1', name: 'agy1', sessionId: 'b1', parts: [] }
  const roster = {
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    prefs: { enterToSend: true, runningEnter: 'steer' },
    questions: {},
    views: {},
    exchangeTurns: {},
    readOnly: null,
  }
  const team = {
    actions: {
      noteSent() { return () => {} },
      send: async (id, text, opts) => { sentCalls.push({ id, text, opts }) },
      stopChat() {},
      clearQuote() {},
      speech: () => undefined,
      openVoice() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({ visits: {} }),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map([['b1', { running: true }]])),
      useSessionQueues: s => s({}),
      useWork: s => s({ bots: { b1: { running: true } }, approvals: [] }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount(Chat, { sessionId: 'b1', team })
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 2,
      hasMore: false,
      projections: { asOfSeq: 2, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
      records: [
        { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
        { type: 'event', event: { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '先做迁移' }] } } },
      ],
    })
    await tick()
    await tick()

    // Send while busy with runningEnter: 'steer' -> the optimistic row shows until host splice arrives.
    const ta = all(inst.render(), n => n.type === 'textarea')[0]
    ta.props.onChange({ target: { value: '顺便看下 t3code' } })
    const btn = all(inst.render(), n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
    btn.props.onClick()
    await tick()
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0].opts.mode, 'steer')
    const rpcId = sentCalls[0].opts.requestId

    let tree = inst.render()
    const pendingBefore = all(tree, n => n.props?.['data-pending-claimed'] === '')
    assert.equal(pendingBefore.length, 1, 'optimistic pending bubble appears before host splice')

    // Host appends agent/inbox/spliced (target: next-step) -> optimistic pending clears AND unread steering row appears (no duplicate!).
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 3,
        time: 2000,
        data: {
          target: 'next-step',
          start: 0,
          inserted: [{
            id: 'steer-live-1',
            role: 'user',
            source: { kind: 'user', rpcId },
            content: [{ type: 'text', text: '顺便看下 t3code' }],
          }],
        },
      },
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-pending-claimed'] === '').length, 0, 'optimistic pending clears on next-step splice')
    const steerRows = all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg' && n.props?.['data-pending-steering'] === '')
    assert.equal(steerRows.length, 1, 'host-authoritative unread steering bubble renders immediately')
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg').length, 2, 'zero duplicate user bubbles (1 committed + 1 pending steering)')

    // Turn 2 commits user/message -> unread steering row transitions cleanly to committed UserRow.
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'agent/inbox/spliced', seq: 4, time: 2500, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    })
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 5,
        time: 2600,
        surfaceOp: 'append',
        data: {
          id: 'steer-live-1',
          turn: 2,
          source: { kind: 'user', rpcId },
          content: [{ type: 'text', text: '顺便看下 t3code' }],
        },
      },
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-pending-steering'] === '').length, 0)
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg').length, 2, 'committed message replaces pending steering with zero duplicates')
  } finally {
    inst.unmount()
  }
})

test('a sent message keeps its place while a part switch hands it on, and only a parked one moves to the queue', async () => {
  fetchCtrl.reset()
  const sent = []
  const bot = { id: 'b1', name: 'Bot', sessionId: 'b1', parts: [] }
  const roster = {
    bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, prefs: { enterToSend: true },
    questions: {}, views: {}, exchangeTurns: {}, readOnly: null,
  }
  let queues = {}
  let hostId = null
  const status = new Map()
  const team = {
    actions: {
      noteSent() { return () => {} },
      send: async (id, text, opts) => {
        sent.push({ id, text, opts })
        if (hostId === null) return
        const requestId = hostId
        hostId = null
        throw Object.assign(new Error('Not stored yet'), { code: 'bot/unavailable', details: { requestId } })
      },
      updateSessionQueue: async () => ({ accepted: true }),
      stopChat() {}, clearQuote() {}, speech: () => undefined, openVoice() {}, canReferenceChat: () => false,
    },
    hooks: {
      useRoster: s => s(roster), useUi: s => s({ visits: {} }), useTurnClock: s => s({}),
      useSessionStatus: s => s(status), useSessionQueues: s => s(queues), useWork: s => s({ bots: {}, approvals: [] }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount(Chat, { sessionId: 'b1', team })
  const settle = async () => { inst.render(); await tick(); await tick(); return inst.render() }
  const bubbles = tree => all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg')
  const docked = tree => all(tree, n => n.type === 'li' && typeof n.props?.['data-queue-id'] === 'string').map(n => n.props['data-queue-id'])
  const event = (seq, type, data) => fetchCtrl.latest().push('frame', { type: 'event', event: { type, seq, time: 1000 + seq, data } })
  const send = async (text) => {
    all(inst.render(), n => n.type === 'textarea')[0].props.onChange({ target: { value: text } })
    all(inst.render(), n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await settle()
    const rpcId = sent.at(-1).opts.requestId
    return { id: `m:${text}`, role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] }
  }
  const snapshot = (id, records = [], cursor = 0) => fetchCtrl.latest().push('frame', {
    type: 'snapshot', header: { id, cwd: '/repo' }, cursor, hasMore: false,
    projections: { asOfSeq: cursor, values: { inbox: { 'next-turn': [], 'next-step': [] } } }, records,
  })
  try {
    inst.render()
    await tick()
    snapshot('b1')
    await settle()

    const message = await send('hello')
    assert.equal(bubbles(await settle()).length, 1)

    // Claimed by a turn, then put back because the chat moves to a fresh part.
    event(1, 'turn/start', { turn: 1 })
    event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    event(3, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    assert.equal(bubbles(await settle()).length, 1, 'claimed: one bubble')
    queues = { b1: [{ id: message.id, content: message.content, source: message.source, moving: true }] }
    event(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    event(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    let tree = await settle()
    assert.equal(bubbles(tree).length, 1, 'handed back: still in the conversation')
    assert.equal(all(tree, n => n.props?.['data-sending'] !== undefined).length, 0, 'and not marked as sending again')
    assert.deepEqual(docked(tree), [], 'its queue row stays hidden')
    await new Promise(resolve => setTimeout(resolve, 1600))
    assert.equal(bubbles(await settle()).length, 1, 'however long the switch takes')

    // The new part opens and commits it.
    queues = {}
    const next = { ...bot, sessionId: 'b1-p2', parts: ['b1'] }
    roster.bots = [next]
    roster.byId = { b1: next, 'b1-p2': next }
    inst.render({ sessionId: 'b1-p2', team })
    await tick()
    snapshot('b1-p2', [{ type: 'event', event: { type: 'user/message', seq: 1, time: 3000, data: message } }], 1)
    tree = await settle()
    assert.equal(bubbles(tree).length, 1, 'committed: the same single bubble')
    assert.equal(all(tree, n => n.props?.['data-pending-claimed'] === '').length, 0)

    // One nothing is about to read belongs to the Queue Dock.
    const parked = await send('later')
    queues = { 'b1-p2': [{ id: parked.id, content: parked.content, source: parked.source }] }
    assert.equal(bubbles(await settle()).length, 2)
    await new Promise(resolve => setTimeout(resolve, 1600))
    tree = await settle()
    assert.equal(bubbles(tree).length, 1, 'parked: leaves the conversation')
    assert.deepEqual(docked(tree), [parked.id], 'and shows in the queue')

    // Read, put back, and read again: the second time it holds its place through a switch too.
    const splice = (seq, removedCount, inserted) => event(seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount, inserted })
    event(2, 'turn/start', { turn: 1 })
    splice(3, 0, [parked])
    splice(4, 1, [])
    assert.equal(bubbles(await settle()).length, 2)
    splice(5, 0, [parked])
    event(6, 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await settle()
    await new Promise(resolve => setTimeout(resolve, 1600))
    assert.deepEqual(docked(await settle()), [parked.id], 'put back: in the queue again')
    event(7, 'turn/start', { turn: 2 })
    splice(8, 1, [])
    await settle()
    queues = { 'b1-p2': [{ ...queues['b1-p2'][0], moving: true }] }
    splice(9, 0, [parked])
    event(10, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    tree = await settle()
    assert.deepEqual(docked(tree), [], 'handed on: not in the queue')
    assert.equal(bubbles(tree).length, 2, 'but in the conversation')

    // A retry under the host's own id is still one message.
    hostId = 'host-id'
    const retried = await send('again')
    assert.equal(retried.source.rpcId, 'host-id')
    event(11, 'agent/inbox/spliced', { target: 'next-turn', start: 1, removedCount: 0, inserted: [retried] })
    tree = await settle()
    assert.equal(bubbles(tree).filter(n => textOf(n).includes('again')).length, 1, 'one bubble under either id')

    // Told to a running turn, then taken back before it was read.
    status.set('b1-p2', { running: true })
    inst.render()
    const input = () => all(inst.render(), n => n.type === 'textarea')[0].props
    input().onChange({ target: { value: 'wait' } })
    input().onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {}, nativeEvent: {}, target: { value: 'wait' }, currentTarget: { value: 'wait' } })
    await settle()
    const steered = sent.at(-1)
    assert.equal(steered.opts.mode, 'steer')
    const steer = { id: 'm:wait', role: 'user', source: { kind: 'user', rpcId: steered.opts.requestId }, content: [{ type: 'text', text: 'wait' }] }
    const step = (seq, removedCount, inserted) => event(seq, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount, inserted, ...(removedCount ? { outcome: 'canceled' } : {}) })
    const waits = tree => bubbles(tree).filter(n => textOf(n).includes('wait')).length
    step(12, 0, [steer])
    assert.equal(waits(await settle()), 1)
    step(13, 1, [])
    await settle()
    await new Promise(resolve => setTimeout(resolve, 1600))
    assert.equal(waits(await settle()), 0, 'gone, though the turn is still running')
  } finally {
    inst.unmount()
  }
})
