import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { indexRoster } from '../src/client/sources.js'

// The sidebar imports the browser's React; bundle it with a minimal stand-in, as the
// sidebar tests do: components run as plain functions, and each mounted one keeps its
// refs and runs an effect after a render when the effect's dependencies changed.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { BotReturn, AgentReturn, TeamSidebar, landingPlan } from './src/client/sidebar.js'\nexport { clientErrors } from './src/client/diagnostics.js'\nexport { MoMoArtwork } from './src/client/brand.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let hooks
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useRef: initial => hooks.ref(initial), useEffect: (run, deps) => hooks.effect(run, deps), useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, useState: initial => [initial, () => {}], useId: () => 'id',
  // The bundled Deep View widgets make a React context when their module loads.
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}

function mount(component) {
  const slots = []
  return (props) => {
    let at = 0
    const effects = []
    hooks = {
      ref: initial => (slots[at++] ??= { current: initial }),
      effect: (run, deps) => {
        const i = at++
        if (slots[i] !== undefined && deps.every((value, index) => value === slots[i][index])) return
        slots[i] = deps
        effects.push(run)
      },
    }
    const tree = component(props)
    hooks = undefined
    for (const run of effects) run()
    return tree
  }
}

// One page load: a fresh copy of the client modules, under the app bridge it was given.
function page(dsBotApp, documentStub = {}, globals = {}) {
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, querySelector: () => null, documentElement: { setAttribute() {}, removeAttribute() {} }, ...documentStub },
    setTimeout: () => 0, clearTimeout() {},
    ...(dsBotApp === undefined ? {} : { dsBotApp }),
    ...globals,
  })
  return module.exports
}

const BEFORE_STATE = { ready: false, mainBotId: null, bots: [], rooms: [], agents: [], byId: {}, roomsById: {}, agentOf: {} }
const main = { id: 'main', name: 'DeepSeek', createdAt: 1 }
const TEAM = { ...BEFORE_STATE, ready: true, revision: 1, mainBotId: 'main', mainBotIds: ['main'], bots: [main], byId: { main } }

const sidebarProps = roster => ({
  wide: true, actions: { landOn() {} },
  useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
  useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
})
const returnProps = (mode, roster) => ({ wide: true, actions: {}, useSurface: pick => pick({ mode }), useRoster: pick => pick(roster) })

// The team column's content sits inside the frame's column, under a Fragment.
const drawsSide = node => node !== null && typeof node === 'object'
  && (node.props?.className === 'bt-side' || (node.props?.children ?? []).flat().some(drawsSide))

function readyCalls() {
  const calls = []
  return { calls, app: { ready: (...args) => { calls.push(args) } } }
}

test('the desktop app hears once that the team sidebar drew the first state', async () => {
  const { calls, app } = readyCalls()
  const { TeamSidebar } = page(app)
  const sidebar = mount(TeamSidebar)
  sidebar(sidebarProps(BEFORE_STATE))
  await setImmediate()
  assert.deepEqual(calls, [], 'the sidebar is not ready before the first state')
  sidebar(sidebarProps(TEAM))
  await setImmediate()
  assert.deepEqual(calls, [[]])
  sidebar(sidebarProps({ ...TEAM, revision: 2 }))
  mount(TeamSidebar)(sidebarProps(TEAM))
  await setImmediate()
  assert.deepEqual(calls, [[]], 'later states and a second mount report nothing more')
})

// The report locates the default Main Bot avatar for the startup cat handoff.
const momoTeam = { ...TEAM, byId: { main: { ...main, color: 'violet', avatar: { shape: 'momo-cat' } } } }
const avatarPage = app => page(app, {
  querySelector: selector => (selector === '.bt-side [data-bot-id="main"] .bt-mark' ? { checkVisibility: () => true, getBoundingClientRect: () => ({ left: 98, top: 70, width: 60, height: 60 }) } : null),
  documentElement: { clientWidth: 1280, clientHeight: 800, setAttribute() {}, removeAttribute() {} },
})

test('the report says where the Main Bot\'s MoMo cat is drawn', async () => {
  const { calls, app } = readyCalls()
  mount(avatarPage(app).TeamSidebar)(sidebarProps(momoTeam))
  await setImmediate()
  // The place was made in the page's own realm: compared by value.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[{ x: 98, y: 70, width: 60, height: 60, viewportWidth: 1280, viewportHeight: 800 }]])
})

test('the place is where the team column comes to rest, not where its slide-in has it', async () => {
  // Measured as the column first draws: its slide has it 270 px off to the left (and, to catch
  // either axis, 10 px up).
  const column = { offsetLeft: 0, offsetTop: 0, getBoundingClientRect: () => ({ left: -270, top: -10 }) }
  const mark = { checkVisibility: () => true, closest: selector => (selector === '.bt-leftcol' ? column : null), getBoundingClientRect: () => ({ left: -172, top: 60, width: 60, height: 60 }) }
  const { calls, app } = readyCalls()
  mount(page(app, {
    querySelector: selector => (selector === '.bt-side [data-bot-id="main"] .bt-mark' ? mark : null),
    documentElement: { clientWidth: 1280, clientHeight: 800, setAttribute() {}, removeAttribute() {} },
  }).TeamSidebar)(sidebarProps(momoTeam))
  await setImmediate()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[{ x: 98, y: 70, width: 60, height: 60, viewportWidth: 1280, viewportHeight: 800 }]])
})

test('a Main Bot in another look or a photo reports no place', async () => {
  for (const avatar of [{ shape: 'star' }, { shape: 'whale', image: 'data:image/png;base64,AA' }]) {
    const { calls, app } = readyCalls()
    mount(avatarPage(app).TeamSidebar)(sidebarProps({ ...momoTeam, byId: { main: { ...main, color: 'violet', avatar } } }))
    await setImmediate()
    assert.deepEqual(calls, [[]], JSON.stringify(avatar))
  }
})

test('in Agent mode the return button reports what the team sidebar would', async () => {
  const { calls, app } = readyCalls()
  const { BotReturn, TeamSidebar } = page(app)
  const button = mount(BotReturn)
  assert.equal(button(returnProps('bot', TEAM)), null)
  button(returnProps('agent', BEFORE_STATE))
  await setImmediate()
  assert.deepEqual(calls, [])
  button(returnProps('agent', TEAM))
  mount(TeamSidebar)(sidebarProps(TEAM))
  await setImmediate()
  assert.deepEqual(calls, [[]])
})

test('the return button says where it goes, and a click goes back to the Bot surface', () => {
  const { app } = readyCalls()
  const { BotReturn } = page(app)
  const text = node => (typeof node === 'string' ? node : [node?.props?.children].flat().filter(Boolean).map(text).join(''))
  const modes = []
  const wide = mount(BotReturn)({ ...returnProps('agent', TEAM), actions: { setSurface: mode => modes.push(mode) } })
  assert.equal(wide.props['aria-label'], 'Back to MoMo bot')
  assert.equal(text(wide), 'Back to MoMo bot')
  wide.props.onClick()
  assert.deepEqual(modes, ['bot'])
  // The narrow footer keeps the whale alone; the name stays in the label and tooltip.
  const narrow = mount(BotReturn)({ ...returnProps('agent', TEAM), wide: false })
  assert.equal(narrow.props['aria-label'], 'Back to MoMo bot')
  assert.equal(narrow.props.title, 'Back to MoMo bot')
  assert.equal(text(narrow), '')
})

test('the Agent return button names its destination at either width and switches directly', () => {
  const { AgentReturn } = page()
  const text = node => (typeof node === 'string' ? node : [node?.props?.children].flat().filter(Boolean).map(text).join(''))
  const modes = []
  for (const wide of [true, false]) {
    const button = AgentReturn({ wide, actions: { setSurface: mode => modes.push(mode) } })
    assert.equal(button.type, 'button')
    assert.equal(button.props['aria-label'], 'Back to MoMo agent')
    assert.equal(button.props.title, 'Back to MoMo agent')
    assert.equal(text(button), wide ? 'Back to MoMo agent' : '')
    button.props.onClick()
  }
  assert.deepEqual(modes, ['agent', 'agent'])
})

test('the Agent return button stays out when its host cannot change surfaces', () => {
  const { AgentReturn } = page()
  assert.equal(AgentReturn({ wide: true, actions: {} }), null)
  assert.equal(AgentReturn({ wide: false, actions: { setSurface: undefined } }), null)
})

test('without the app bridge or its ready() the sidebar draws as before', async () => {
  for (const app of [undefined, {}]) {
    const { TeamSidebar, clientErrors } = page(app)
    const tree = mount(TeamSidebar)(sidebarProps(TEAM))
    await setImmediate()
    assert.ok(drawsSide(tree))
    assert.equal(clientErrors().length, 0)
  }
})

test('a ready() that throws is noted and the sidebar stays', async () => {
  const { TeamSidebar, clientErrors } = page({ ready: () => { throw new Error('bridge gone') } })
  const tree = mount(TeamSidebar)(sidebarProps(TEAM))
  await setImmediate()
  assert.ok(drawsSide(tree))
  assert.deepEqual(Array.from(clientErrors(), entry => entry.text), ['app ready: bridge gone'])
})

// The desktop app's start window hands its whale over at the top of its jump: the sidebar draws a
// copy of the avatar there, holds it while the windows cross-fade, then glides it onto the avatar.
for (const { name, artwork, imageArtwork, catArtwork, targetShape = 'whale' } of [
  { name: 'the default avatar', artwork: null },
  { name: 'the image URL artwork', artwork: '/assets/momo-cat.png', imageArtwork: '/assets/momo-cat.png' },
  { name: 'the object image URL artwork', artwork: { src: '/assets/start-cat.png' }, imageArtwork: '/assets/start-cat.png' },
  { name: 'the layered desktop character', artwork: { shape: 'momo-cat' }, catArtwork: true },
  { name: 'the layered character with a legacy startup image', artwork: { shape: 'momo-cat', src: '/assets/start-cat.png' }, catArtwork: true },
  { name: 'the layered character over a custom target avatar', artwork: { shape: 'momo-cat' }, catArtwork: true, targetShape: 'image' },
]) test(`${name} glides onto the Main Bot's avatar`, async () => {
  const element = tagName => {
    const el = { tagName, style: { setProperty() {} }, children: [], attributes: {}, animations: [], removed: false }
    el.append = child => { el.children.push(child) }
    el.setAttribute = (name, value) => { el.attributes[name] = value }
    el.removeAttribute = (name) => { delete el.attributes[name] }
    el.remove = () => { el.removed = true }
    el.animate = (frames, timing) => { const run = { frames, timing, finished: Promise.resolve(), cancel() {} }; el.animations.push(run); return run }
    return el
  }
  // The hand-off can come while the column still slides in: the copy goes where it comes to rest.
  const column = { offsetLeft: 0, offsetTop: 0, getBoundingClientRect: () => ({ left: -40, top: 0 }) }
  const clone = element('span')
  clone.setAttribute('data-live', '')
  const mark = { ...element(), checkVisibility: () => true, closest: selector => (selector === '.bt-leftcol' ? column : null), getBoundingClientRect: () => ({ left: 58, top: 70, width: 60, height: 60 }), cloneNode: deep => {
    assert.equal(deep, true)
    return clone
  } }
  mark.setAttribute('data-live', '')
  mark.setAttribute('data-shape', targetShape)
  const body = element()
  let handoff
  const calls = []
  const app = { ready: (...args) => { calls.push(['ready', ...args]) }, onHandoff: (run) => { calls.push(['onHandoff']); handoff = run } }
  const { MoMoArtwork, TeamSidebar } = page(app, {
    querySelector: selector => (selector === '.bt-side [data-bot-id="main"] .bt-mark' ? mark : null),
    documentElement: { clientWidth: 1280, clientHeight: 800, setAttribute() {}, removeAttribute() {} },
    createElement: element, createElementNS: (namespace, tag) => {
      assert.equal(namespace, 'http://www.w3.org/2000/svg')
      return element(tag)
    }, body,
  }, { getComputedStyle: () => ({ getPropertyValue: () => '#4D6BFE' }) })
  MoMoArtwork.value = artwork
  mount(TeamSidebar)(sidebarProps(momoTeam))
  await setImmediate()
  // Listening before the report goes, so a quick hand-off is not missed.
  assert.deepEqual(calls.map(call => call[0]), ['onHandoff', 'ready'])
  handoff({ x: 584, y: 307, size: 112, hold: 260 })
  const [outer] = body.children
  assert.equal(outer.style.position, 'fixed')
  assert.equal(mark.style.opacity, '0')
  const [across] = outer.animations
  assert.equal(across.frames[0].transform, 'translateX(486px)')
  assert.equal(across.timing.delay, 260)
  const [glide] = outer.children[0].animations
  assert.equal(glide.frames[0].transform, `translateY(237px) scale(${String(112 / 60)})`)
  assert.equal(glide.frames[1].transform, 'none')
  const [copy] = outer.children[0].children
  if (catArtwork) {
    assert.notEqual(copy, clone, 'the brand cat is independent of the Main Bot avatar')
    assert.equal(copy.attributes['data-shape'], 'momo-cat')
    assert.equal(copy.attributes['data-live'], undefined)
    const [svg] = copy.children
    assert.equal(svg.tagName, 'svg')
    assert.equal(svg.attributes.viewBox, '0 0 100 100')
    assert.match(svg.innerHTML, /class="bt-momo-body"/u)
    assert.match(svg.innerHTML, /class="bt-momo-tail"/u)
    assert.equal((svg.innerHTML.match(/class="bt-eye"/gu) ?? []).length, 2)
    assert.doesNotMatch(svg.innerHTML, /%MASK%/u)
    assert.match(svg.innerHTML, /id="bt-handoff-\d+-cat-happy-0"/u)
  } else if (imageArtwork) {
    assert.equal(outer.attributes['aria-hidden'], 'true')
    assert.equal(copy.tagName, 'img')
    assert.equal(copy.src, imageArtwork)
  } else {
    assert.equal(copy, clone, 'the original avatar remains the standalone fallback')
    assert.equal(clone.attributes['data-live'], undefined)
  }
  if (catArtwork || imageArtwork) {
    assert.equal(copy.animations[0].frames.at(-1).opacity, 0)
    assert.equal(mark.animations[0].frames.at(-1).opacity, 1)
  }
  assert.equal(mark.attributes['data-live'], '', 'the live avatar stays unchanged')
  assert.equal(mark.attributes['data-shape'], targetShape, 'the saved avatar keeps its own look')
  await setImmediate()
  // Landed: the copy goes, the avatar is back and gives its small bounce.
  assert.equal(outer.removed, true)
  assert.equal(mark.style.opacity, '')
  assert.equal(mark.animations.length, catArtwork || imageArtwork ? 2 : 1)
})

test('landingPlan keeps a stable key across unrelated roster updates and tracks room part switches', () => {
  const { landingPlan } = page()
  const chief = { id: 'chief', name: 'Chief', sessionId: 'p2', parts: ['p1'] }
  const ops = { id: 'room-1', name: 'Ops', sessionId: 'r2', ownParts: ['r1'] }
  const roster1 = {
    ready: true, revision: 1, mainBotId: 'chief',
    byId: { chief, p1: chief, p2: chief },
    roomsById: { 'room-1': ops, r1: ops, r2: ops },
    agentOf: {},
  }
  const roster2 = { ...roster1, revision: 2 }
  // Following a Bot part switch produces the same key across unrelated roster updates.
  const follow1 = landingPlan({ mainView: 'p1|0', roster: roster1, last: null })
  const follow2 = landingPlan({ mainView: 'p1|0', roster: roster2, last: follow1.nextLast })
  assert.equal(follow1.kind, 'follow-bot')
  assert.equal(follow1.key, follow2.key)
  // After an archived part clears mainView, the home recovery key stays stable for the same target.
  const home1 = landingPlan({ mainView: '', roster: roster1, last: follow1.nextLast })
  const home2 = landingPlan({ mainView: '', roster: roster2, last: home1.nextLast })
  assert.equal(home1.kind, 'home')
  assert.equal(home1.delay, 0)
  assert.equal(home1.key, home2.key)
  // A group chat moving to a fresh part also keeps lastChat so archiving its old part follows it.
  const roomPlan = landingPlan({ mainView: 'r1|0', roster: roster1, last: null })
  assert.equal(roomPlan.kind, 'follow-room')
  assert.deepEqual({ ...roomPlan.nextLast }, { kind: 'room', id: 'room-1', roomId: 'room-1', sessionId: 'r1' })
  const roomHome = landingPlan({ mainView: '', roster: roster1, last: roomPlan.nextLast })
  assert.equal(roomHome.kind, 'home')
  assert.equal(roomHome.delay, 0)
  assert.equal(roomHome.last.id, 'room-1')
  // An unindexed non-blank session that later appears in roster as a Bot or Room changes plan.key so lastChat updates.
  const unindexed = { ready: true, mainBotId: 'chief', byId: { chief: { id: 'chief', sessionId: 'chief' } }, roomsById: {}, agentOf: {} }
  const beforeBot = landingPlan({ mainView: 'p2|0', roster: unindexed, last: null })
  const afterBot = landingPlan({ mainView: 'p2|0', roster: roster1, last: beforeBot.nextLast })
  assert.equal(beforeBot.kind, 'stay')
  assert.equal(afterBot.kind, 'stay')
  assert.equal(beforeBot.nextLast, null)
  assert.equal(afterBot.nextLast.id, 'chief')
  assert.notEqual(beforeBot.key, afterBot.key)
  // Moving between two non-current parts updates key so lastChat.sessionId stays accurate.
  const multiPartRoster = {
    ready: true, mainBotId: 'chief',
    byId: { chief: { id: 'chief', sessionId: 'p3' }, p1: { id: 'chief', sessionId: 'p3' }, p2: { id: 'chief', sessionId: 'p3' }, p3: { id: 'chief', sessionId: 'p3' } },
    roomsById: {}, agentOf: {},
  }
  const followP1 = landingPlan({ mainView: 'p1|0', roster: multiPartRoster, last: null })
  const followP2 = landingPlan({ mainView: 'p2|0', roster: multiPartRoster, last: followP1.nextLast })
  assert.notEqual(followP1.key, followP2.key)
  assert.equal(followP2.nextLast.sessionId, 'p2')
})


test('landingPlan keeps a secondary conversation selected and follows only its own parts', () => {
  const { landingPlan } = page()
  const bot = { id: 'chief', sessionId: 'main', conversations: [
    { id: 'chief', botId: 'chief', sessionId: 'main', isMain: true },
    { id: 'alpha', botId: 'chief', sessionId: 'alpha-2', parts: ['alpha-1'] },
    { id: 'beta', botId: 'chief', sessionId: 'beta-2', parts: ['beta-1'] },
  ] }
  const roster = indexRoster({ ready: true, mainBotId: 'chief', bots: [bot], rooms: [] })
  const alpha = landingPlan({ mainView: 'alpha-2|0', roster, last: null })
  assert.equal(alpha.kind, 'stay')
  assert.equal(alpha.nextLast.id, 'alpha')
  assert.equal(alpha.nextLast.botId, 'chief')
  assert.equal(alpha.nextLast.conversationId, 'alpha')
  const beta = landingPlan({ mainView: 'beta-2|0', roster, last: alpha.nextLast })
  assert.equal(beta.kind, 'stay')
  assert.equal(beta.nextLast.id, 'beta')
  const follow = landingPlan({ mainView: 'alpha-1|0', roster, last: beta.nextLast })
  assert.equal(follow.kind, 'follow-bot')
  assert.equal(follow.id, 'alpha')
  const home = landingPlan({ mainView: '', roster, last: follow.nextLast })
  assert.equal(home.last.conversationId, 'alpha')
  assert.ok(home.key.endsWith(':alpha-2'))
})
