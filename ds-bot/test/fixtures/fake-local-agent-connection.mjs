import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [kind, scenario, trace, ...args] = process.argv.slice(2)
const log = value => appendFileSync(trace, JSON.stringify(value) + '\n')
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const notice = (method, params) => send({ jsonrpc: '2.0', method, params })
const reply = (id, result = {}) => send({ jsonrpc: '2.0', id, result })
const failAuth = id => send({ jsonrpc: '2.0', id, error: { code: kind === 'acp' ? -32000 : -32603, message: 'Invalid API key: sample-fixture-message' } })
const acpErrors = { 'invalid-endpoint': 'Invalid custom base URL: fixture-address', offline: 'fetch failed: ECONNREFUSED', 'unexpected-acp': 'Unexpected session setup error' }
log({ cwd: process.cwd(), profile: process.env.MOMO_CONNECTION_FIXTURE_PROFILE, hostKeyInherited: Boolean(process.env.GEMINI_API_KEY) })

if (scenario === 'hang') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}

for await (const line of createInterface({ input: process.stdin })) {
  if (scenario === 'hang') continue
  const { id, method, params, type, message, result } = JSON.parse(line)
  log({ method, type })
  if (kind === 'claude') {
    assert.equal(type, 'user')
    assert.match(message.content[0].text, /connectivity check/)
    for (const flag of ['--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) assert.ok(args.includes(flag))
    assert.equal(args[args.indexOf('--tools') + 1], '')
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan')
    send({ type: 'system', subtype: 'init' })
    send(scenario === 'auth'
      ? { type: 'result', subtype: 'error', is_error: true, result: 'Authentication failed' }
      : { type: 'result', subtype: 'success', is_error: false, result: 'OK' })
  } else if (method === 'initialize') {
    if (kind === 'acp') assert.equal(params.clientCapabilities.terminal, false)
    reply(id, { agentCapabilities: { sessionCapabilities: { close: {} } } })
  } else if (method === 'config/read') {
    reply(id, { config: { mcp_servers: { existing: {} } } })
  } else if (method === 'thread/start') {
    assert.equal(params.ephemeral, true)
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.approvalPolicy, 'never')
    assert.ok(args.includes('features.hooks=false'))
    assert.ok(args.includes('features.plugins=false'))
    assert.equal(params.config.mcp_servers.existing.enabled, false)
    reply(id, { thread: { id: 'thread' } })
  } else if (method === 'turn/start') {
    assert.match(params.input[0].text, /connectivity check/)
    if (scenario === 'auth') {
      failAuth(id)
      continue
    }
    reply(id, { turn: { id: 'turn' } })
    notice('item/completed', { threadId: 'thread', item: { type: 'agentMessage', text: 'OK' } })
    notice('turn/completed', { threadId: 'thread', turn: { status: 'completed' } })
  } else if (method === 'session/new') {
    assert.deepEqual(params.mcpServers, [])
    if (Object.hasOwn(acpErrors, scenario)) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: acpErrors[scenario] } })
      continue
    }
    if (scenario === 'auth') {
      failAuth(id)
      continue
    }
    if (args.includes('--approval-mode')) {
      const profile = JSON.parse(readFileSync(join(params.cwd, '.gemini/settings.json'), 'utf8'))
      assert.equal(profile.hooksConfig.enabled, false)
      assert.equal(args[args.indexOf('--approval-mode') + 1], 'plan')
      assert.equal(process.env.NO_BROWSER, '1')
    }
    const currentModeId = scenario === 'unsupported' || scenario === 'switch-mode' ? 'default' : 'plan'
    const availableModes = [{ id: 'default' }, ...(scenario === 'unsupported' ? [] : [{ id: 'plan' }])]
    reply(id, { sessionId: 'session', modes: { currentModeId, availableModes } })
  } else if (method === 'session/set_mode') {
    assert.equal(scenario, 'switch-mode')
    assert.equal(params.modeId, 'plan')
    reply(id)
  } else if (method === 'session/prompt') {
    assert.match(params.prompt[0].text, /connectivity check/)
    if (scenario === 'rejected-key' || scenario === 'model-denied') {
      const error = scenario === 'rejected-key'
        ? { code: 400, message: 'API key not valid. Please pass a valid API key.' }
        : { code: 403, message: 'The configured model is not accessible.' }
      send({ jsonrpc: '2.0', id, error })
      continue
    }
    if (scenario === 'permission') {
      send({ jsonrpc: '2.0', id: 'approval', method: 'session/request_permission', params: { sessionId: 'session' } })
      log({ promptId: id })
    } else {
      if (scenario !== 'no-answer') notice('session/update', { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } })
      reply(id, { stopReason: 'end_turn' })
    }
  } else if (id === 'approval') {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    const entries = readFileSync(trace, 'utf8').trim().split('\n').map(record => JSON.parse(record))
    reply(entries.find(entry => entry.promptId !== undefined).promptId, { stopReason: 'refusal' })
  } else if (method === 'session/close') reply(id)
}
