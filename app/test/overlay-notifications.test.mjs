import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

test('desktop and plugin notify when the focused conversation is covered', async t => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { Overlays as DesktopOverlays } from './app/ui/src/overlays-lazy.js'
        export { Overlays as PluginOverlays } from './ds-bot/src/client/overlays.js'
        export { indexRoster } from './ds-bot/src/client/sources.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { window, document } = installMiniDom()
  document.hasFocus = () => true
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const notices = []
  window.dsBotApp = { notify: notice => notices.push(notice.sessionId) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, name => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`Unexpected external import: ${name}`)
  })

  const { DesktopOverlays, PluginOverlays, indexRoster } = mod.exports
  const roster = indexRoster({ bots: [{ id: 'writer', name: 'Writer', sessionId: 'writer-part' }] })
  const list = { byId: { 'writer-part': { id: 'writer-part', retainedBy: { mainView: 1 } } } }
  const dockedInbox = { inbox: true, inboxDocked: true }
  for (const [surface, Overlays] of [['desktop', DesktopOverlays], ['plugin', PluginOverlays]]) {
    for (const [caseName, ui, expected] of [
      ['docked Inbox beside the chat', dockedInbox, []],
      ['narrow Inbox over the chat', { ...dockedInbox, inboxOverlay: true }, ['writer-part']],
      ['another page over the chat', { chatCovered: true }, ['writer-part']],
    ]) {
      await t.test(`${surface}: ${caseName}`, async () => {
        notices.length = 0
        let completions = {}
        const props = {
          useRoster: pick => pick(roster), useUi: pick => pick(ui), useSessions: pick => pick(list),
          useRegistry: pick => pick(0), useSessionStatus: pick => pick(new Map()),
          useBotCompletions: pick => pick(completions), actions: {}, renderInbox: () => null,
        }
        const root = createRoot(document.createElement('div'))
        const render = () => React.act(() => root.render(React.createElement(Overlays, props)))
        try {
          await render()
          assert.deepEqual(notices, [], 'the initial snapshot is silent')
          completions = { 'writer-part': true }
          await render()
          assert.deepEqual(notices, expected)
        } finally {
          await React.act(() => root.unmount())
        }
      })
    }
  }
})
