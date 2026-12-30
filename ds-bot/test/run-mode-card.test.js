import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { attachMenus, loadClientBundle, makeStatefulReact, menuDocument, menuWindow } from './stateful-react.js'

const source = await loadClientBundle("export { RunModeCard } from './src/client/bot-settings.js'")
const plain = value => JSON.parse(JSON.stringify(value))
const nodes = (tree, match) => Array.isArray(tree) ? tree.flatMap(child => nodes(child, match))
  : !tree || typeof tree !== 'object' || tree.props?.['aria-hidden'] === true ? [] : [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
const text = tree => typeof tree === 'string' ? tree : (Array.isArray(tree) ? tree : tree?.children ?? []).map(text).join('')
const tick = () => new Promise(resolve => setImmediate(resolve))

async function card(t) {
  const hooks = makeStatefulReact()
  const module = { exports: {} }
  const calls = { models: [], updates: [] }
  runInNewContext(source, {
    module, exports: module.exports, btoa, atob, setTimeout, clearTimeout, TextEncoder, TextDecoder, AbortController, URL,
    window: menuWindow(),
    document: { ...menuDocument(), body: { dataset: {} }, documentElement: { dataset: {} } },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: {
      detected: [
        { route: 'local-claude-code', name: 'Claude Code', signedIn: true },
        { route: 'local-codex-cli', name: 'Codex CLI', signedIn: true },
      ],
      profiles: [{ id: 'work', route: 'local-claude-code@work', baseRoute: 'local-claude-code', displayName: 'Work Claude', signedIn: true }],
      custom: [],
    } }) }),
    require: name => name === 'react' ? hooks.React : name === 'react-dom' ? { createPortal: tree => tree } : {},
  })
  const props = {
    bot: { id: 'writer', name: 'Writer', model: 'official/flash' },
    roster: { bots: [], rooms: [], models: [{ ref: 'official/flash', provider: 'official', id: 'flash', name: 'Flash' }] },
    actions: {
      agentModels: route => {
        calls.models.push(route)
        return Promise.resolve({ items: [
          { id: 'default', name: 'CLI default' },
          { id: 'opus', name: 'Opus', resolvedModel: 'claude-opus-5-5' },
          { id: 'claude-fable-5-2', name: 'Fable 5.2' },
        ] })
      },
      updateBot: (id, patch) => { calls.updates.push([id, patch]); return Promise.resolve() },
    },
    run: value => Promise.resolve(value).then(() => true),
    Card: ({ children }) => hooks.React.createElement('section', null, children),
  }
  let tree
  const draw = () => { tree = hooks.render(hooks.React.createElement(module.exports.RunModeCard, props), attachMenus); return tree }
  draw()
  t.after(() => hooks.unmount())
  const trigger = nodes(tree, node => node.props.className === 'bt-model-trigger')[0]
  trigger.props.onClick()
  draw()
  draw()
  const local = nodes(tree, node => node.type === 'button' && text(node) === 'Local agents')[0]
  local.props.onClick()
  draw()
  await tick()
  draw()
  return {
    calls, draw,
    button: label => nodes(tree, node => node.type === 'button' && text(node) === label)[0],
    modelTrigger: () => nodes(tree, node => node.props.className === 'bt-model-trigger')[0],
    model: ref => nodes(tree, node => node.props['aria-description'] === ref)[0],
    async settle() { await tick(); draw() },
  }
}

test('switching to a Claude CLI or profile offers concrete models before confirmation', async t => {
  for (const [route, name] of [['local-claude-code', 'Claude Code'], ['local-claude-code@work', 'Work Claude']]) {
    await t.test(route, async t => {
      const view = await card(t)
      view.button(name).props.onClick()
      assert.deepEqual(view.calls.models, [route], 'choosing a Claude CLI eagerly reads its models')
      view.draw()
      await view.settle()
      assert.ok(view.modelTrigger(), 'the target model is selectable before changing engines')
      assert.ok(view.model(`${route}/opus`), 'CLI aliases remain selectable')
      const exact = view.model(`${route}/claude-fable-5-2`)
      assert.ok(exact, 'the CLI exact model is listed before the roster updates')
      exact.props.onClick()
      view.draw()
      assert.deepEqual(view.calls.updates, [], 'choosing a target model changes only the draft')
      view.button('Change and start a new part').props.onClick()
      await view.settle()
      assert.deepEqual(plain(view.calls.updates), [['writer', { model: `${route}/claude-fable-5-2`, effort: null, changeEngine: true }]])
    })
  }
})

test('canceling a Claude run-mode draft leaves the existing Bot unchanged', async t => {
  const view = await card(t)
  view.button('Claude Code').props.onClick()
  view.draw()
  await view.settle()
  view.model('local-claude-code/opus').props.onClick()
  view.draw()
  view.button('Cancel').props.onClick()
  view.draw()
  assert.equal(view.button('Change and start a new part'), undefined)
  assert.deepEqual(view.calls.updates, [])
})

test('other local engines keep the existing default-model switch behavior', async t => {
  const view = await card(t)
  view.button('Codex CLI').props.onClick()
  view.draw()
  view.model('local-codex-cli/default').props.onClick()
  view.draw()
  view.button('Change and start a new part').props.onClick()
  await view.settle()
  assert.deepEqual(plain(view.calls.updates), [['writer', { model: 'local-codex-cli/default', effort: null, changeEngine: true }]])
})
