import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

let current
const cell = make => current.cells[current.index++] ??= make()
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useMemo: make => make(),
  useRef: value => cell(() => ({ current: value })),
  useState: value => {
    const own = cell(() => ({ value: typeof value === 'function' ? value() : value }))
    return [own.value, next => { own.value = next }]
  },
  useEffect: (make, deps) => {
    const own = cell(() => ({}))
    if (!own.deps || deps.some((value, index) => value !== own.deps[index])) {
      current.effects.push(() => { own.off?.(); own.off = make(); own.deps = deps })
    }
  },
}
globalThis.__READ_ALOUD_REACT__ = react
const reactUrl = `data:text/javascript,${encodeURIComponent(Object.keys(react).map(name => `export const ${name} = (...args) => globalThis.__READ_ALOUD_REACT__.${name}(...args)`).join('\n'))}`
registerHooks({ resolve(name, ctx, next) { return name === 'react' ? { url: reactUrl, shortCircuit: true } : next(name, ctx) } })
const { ReadAloudButton } = await import('../src/client/read-aloud-button.js')
const tick = () => new Promise(resolve => setImmediate(resolve))

const mount = (props) => {
  const instance = {
    cells: [], index: 0, effects: [], props,
    render(next = instance.props) {
      instance.props = next
      instance.index = 0
      current = instance
      const value = ReadAloudButton(next)
      current = null
      for (const run of instance.effects.splice(0)) run()
      return value
    },
    unmount() { for (const own of instance.cells) own?.off?.() },
  }
  return instance
}

test('the message control follows the shared cloud voice setting and exposes Stop while loading', async () => {
  let signal
  let finish
  const calls = []
  const button = mount({ text: '**Hello**.', sessionId: 'bot-1', prefs: { deepseekServices: { tts: 'deepseek', voice: 'tide' } }, actions: {
    synthesizeSpeech(body, ownSignal) { calls.push(body); signal = ownSignal; return new Promise(resolve => { finish = resolve }) },
  } })
  try {
    const idle = button.render()
    assert.equal(idle.props['aria-label'], 'Read aloud')
    idle.props.onClick()
    await tick()
    assert.deepEqual(calls, [{ text: 'Hello.', voice: 'tide' }])
    const reading = button.render()
    assert.equal(reading.props['aria-label'], 'Stop reading')
    assert.equal(reading.props['aria-busy'], true)
    assert.equal(reading.props['data-action-ongoing'], '')
    reading.props.onClick()
    assert.equal(signal.aborted, true)
    finish({ audioBase64: 'AQID' })
    await tick()
    assert.equal(button.render().props['aria-label'], 'Read aloud')
  } finally { button.unmount() }
})

test('Agent and Bot use the system preference without cloud requests and stop when the Session leaves', () => {
  const spoken = []
  let stopped = 0
  globalThis.speechSynthesis = { speak: value => spoken.push(value), cancel() { stopped += 1 } }
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  const button = mount({ text: 'System reply.', sessionId: 'agent-1', className: 'dsb-dsh-act-btn', prefs: { deepseekServices: { tts: 'system' } }, actions: { synthesizeSpeech() { assert.fail('system reading must not submit cloud requests') } } })
  try {
    const idle = button.render()
    assert.equal(idle.props.className, 'dsb-dsh-act-btn bt-read-aloud')
    idle.props.onClick()
    assert.equal(spoken[0].text, 'System reply.')
    assert.equal(button.render().props['aria-label'], 'Stop reading')
    button.render({ ...button.props, sessionId: 'agent-2' })
    assert.ok(stopped >= 2)
    assert.equal(button.render().props['aria-label'], 'Read aloud')
  } finally { button.unmount(); delete globalThis.speechSynthesis; delete globalThis.SpeechSynthesisUtterance }
})
