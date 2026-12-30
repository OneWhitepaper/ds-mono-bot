import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const emptyViews = `
  export const NotificationWatcher = () => null
  export const SideAppOpens = () => null
  export const AnnouncementDialog = () => null
  export const NewChat = () => null
  export const InboxPane = () => null
  export const ExchangeDialog = () => null
  export const VoiceMode = () => null
  export const SettingsDialog = () => null
  export const TelemetryNotice = () => null
  export const ReleaseNotesDialog = () => null
  export const ContextMenu = () => null
  export const MemoryDialog = () => null
  export const GroupSearch = () => null
  export const GroupActivityDialog = () => null
  export const CommandPalette = () => null
  export const ConversationEditor = () => null
  export const ConversationSearch = () => null
  export const ConversationMemoryPanel = () => null
  export const OpeningCover = () => null
  export const RecoveryOpeningCover = () => null
  export const openingModel = () => null
  export const preloadSettingsDialog = () => {}
`

async function loadHost(entry) {
  const views = /\/(notifications|side-app-opens|announcement-dialog|notification-watcher|new-chat|inbox|exchange|voice|settings-entry|settings-entry-lazy|privacy-page|release-notes-dialog|context-menu|memory-panel|group-search|group-activity|palette|bot-conversations|conversation-search|conversation-memory-panel|opening|opening-model|session-recovery-card)\.js$/
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true, format: 'cjs', write: false, external: ['react', 'react-dom'],
    plugins: [{ name: 'workspace-children', setup(builder) {
      builder.onResolve({ filter: views }, () => ({ path: 'views', namespace: 'workspace-test' }))
      builder.onResolve({ filter: /\/(browser-pane|motion|overlay-boundary|overlay-hooks)\.js$/ }, args => ({
        path: args.path.split('/').at(-1), namespace: 'workspace-test',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'workspace-test' }, ({ path }) => ({ contents:
        path === 'views' ? emptyViews : path === 'browser-pane.js' ? `
          import { createElement as h, useState } from 'react'
          export const PANEL_LINGER_MS = 300
          export function BotPanel({ pane, leaving }) {
            const [count, setCount] = useState(0)
            return h('aside', { 'data-workspace-panel': pane.id, 'data-leaving': leaving || undefined },
              h('button', { onClick: () => setCount(value => value + 1) }, String(count)))
          }
        ` : path === 'motion.js' ? `
          export const SPRING_SLIDE = {}
          export const reducedMotion = () => true
          export const useLinger = value => [value, false]
        ` : path === 'overlay-boundary.js' ? 'export const OverlayBoundary = ({ children }) => children'
          : 'export const settingsOwnsKeyboard = () => true',
      }))
    } }],
  })
  const sandbox = {
    module: { exports: {} }, require: createRequire(import.meta.url),
    window, document, setTimeout, clearTimeout, IS_REACT_ACT_ENVIRONMENT: true,
  }
  runInNewContext(outputFiles[0].text, sandbox)
  return sandbox.module.exports.Overlays
}

const hosts = [
  ['plugin', '../../ds-bot/src/client/overlays.js'],
  ['desktop', '../ui/src/overlays-lazy.js'],
]

for (const [name, entry] of hosts) {
  test(`${name} workspace uses its Agent slot and preserves panel state across flow resizing`, async () => {
    installMiniDom()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    window.innerWidth = 1033
    const Overlays = await loadHost(entry)
    const mount = document.createElement('div')
    const slot = document.createElement('div')
    document.body.appendChild(mount)
    document.body.appendChild(slot)
    const root = createRoot(mount)
    const roster = { byId: {}, roomsById: {}, ready: false }
    const sessions = { byId: { agent: { id: 'agent', retainedBy: { mainView: 1 } } } }
    let ui = { details: 'agent', view: 'workspace', panelYield: false }
    let frame = { viewport: 1033, sidebarWidth: 188, collapsedWidth: 0 }
    const useRoster = select => select(roster)
    const useSessions = select => select(sessions)
    const useUi = select => select(ui)
    const useFrame = select => select(frame)
    const props = { useRoster, useUi, useSessions, useFrame, useRegistry: select => select({}), actions: {} }
    const render = workspace => act(async () => root.render(h(Overlays, { ...props, workspace })))
    const workspace = { portalTarget: slot, layout: { minWidth: 236, minChatWidth: 320, flowBreakpoint: 720 } }
    const panel = () => document.querySelector('[data-workspace-panel]')
    const resize = width => act(async () => {
      window.innerWidth = width
      frame = { viewport: Math.min(width, width <= 768 ? 680 : width), sidebarWidth: width <= 768 ? 280 : 188, collapsedWidth: 0 }
      root.render(h(Overlays, { ...props, workspace }))
      window.dispatchEvent(new window.Event('resize'))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    try {
      await render(workspace)
      // A failed strictEqual on DOM nodes formats the full cyclic React fiber graph.
      assert.ok(panel().parentNode === slot, 'Agent panel mounts in the flow-capable workspace slot')
      const original = panel()
      await act(async () => original.querySelector('button').dispatchEvent(new window.Event('click')))
      assert.equal(original.textContent, '1')
      for (const width of [800, 740, 700, 640]) {
        await resize(width)
        assert.ok(panel() === original, `${width}px keeps the workspace mounted while it moves into flow`)
        assert.equal(panel().hasAttribute('data-leaving'), false, `${width}px never starts a fold transition`)
        assert.equal(panel().textContent, '1')
      }
      await resize(1033)
      assert.ok(panel() === original)
      assert.equal(panel().textContent, '1')

      ui = { ...ui, details: null }
      await render(workspace)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      assert.ok(panel() === null)

      ui = { ...ui, details: 'bot', panelYield: true }
      await render(undefined)
      assert.ok(panel().parentNode === document.body, 'Bot panels keep their default body portal')
    } finally {
      await act(async () => root.unmount())
      mount.remove()
      slot.remove()
      delete globalThis.IS_REACT_ACT_ENVIRONMENT
    }
  })

  test(`${name} workspace recovers below the flow breakpoint without a frame-store notification`, async () => {
    installMiniDom()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    window.innerWidth = 740
    const Overlays = await loadHost(entry)
    const mount = document.createElement('div')
    const slot = document.createElement('div')
    document.body.appendChild(mount)
    document.body.appendChild(slot)
    const root = createRoot(mount)
    const frame = { viewport: 680, sidebarWidth: 280, collapsedWidth: 0 }
    const roster = { byId: {}, roomsById: {}, ready: false }
    const ui = { details: 'agent', view: 'workspace', panelYield: false }
    const sessions = { byId: {} }
    const props = {
      useRoster: select => select(roster), useUi: select => select(ui),
      useSessions: select => select(sessions), useRegistry: select => select({}),
      useFrame: select => select(frame), actions: {},
      workspace: { portalTarget: slot, layout: { flowBreakpoint: 720 } },
    }
    const panel = () => slot.querySelector('[data-workspace-panel]')
    const resize = width => act(async () => {
      window.innerWidth = width
      window.dispatchEvent(new window.Event('resize'))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    try {
      await act(async () => root.render(h(Overlays, props)))
      assert.ok(panel() === null, '740px folds a non-yielded workspace')
      await resize(700)
      assert.ok(panel(), '700px restores the panel despite the same capped frame snapshot')
      assert.equal(frame.viewport, 680)
      await resize(740)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
      assert.ok(panel() === null, 'leaving flow restores the normal fold behavior')
      await resize(700)
      assert.ok(panel())
    } finally {
      await act(async () => root.unmount())
      mount.remove()
      slot.remove()
      delete globalThis.IS_REACT_ACT_ENVIRONMENT
    }
  })
}
