import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

test('the shared chat dock follows only selectable model conversations and receives live installation revisions', async () => {
  const bundled = await build({ entryPoints: [fileURLToPath(new URL('../src/client/capability-install-session.js', import.meta.url))],
    bundle: true, format: 'cjs', write: false, platform: 'node', logLevel: 'silent', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })
  const module = { exports: {} }
  runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, URL, URLSearchParams,
    require: name => name === 'react' ? { createElement: (type, props) => ({ type, props }) } : {} })
  const { installSessionTarget, CapabilitySessionInstallDock } = module.exports
  const bot = { id: 'writer', sessionId: 'main', parts: ['past'], tasks: [{ sessionId: 'task' }], conversations: [{ id: 'project', sessionId: 'project-chat' }, { id: 'archived', sessionId: 'archived-chat', archived: true }] }
  const roster = { ready: true, byId: { main: bot, past: bot, task: bot, 'project-chat': bot, 'archived-chat': bot, cli: { id: 'cli', sessionId: 'cli', model: 'local-codex-cli/default' } },
    agentOf: { ordinary: 'agent' }, roomsById: { room: {} }, capabilityInstallRevision: 'one' }
  for (const id of ['main', 'project-chat', 'ordinary']) assert.equal(installSessionTarget(roster, id), id)
  for (const id of ['past', 'task', 'archived-chat', 'cli', 'room', 'foreign']) assert.equal(installSessionTarget(roster, id), null, id)
  const useRoster = select => select(roster)
  assert.equal(CapabilitySessionInstallDock({ sessionId: 'ordinary', useRoster }).props.refreshKey, 'one')
  roster.capabilityInstallRevision = 'two'
  roster.readOnly = 'Open elsewhere'
  const next = CapabilitySessionInstallDock({ sessionId: 'ordinary', useRoster })
  assert.equal(next.props.refreshKey, 'two')
  assert.equal(next.props.readOnly, true)
})
