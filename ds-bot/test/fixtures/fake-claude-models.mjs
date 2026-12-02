import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'

const option = name => process.argv[process.argv.indexOf(name) + 1]
const mode = option('--fixture-model-mode')
const trace = option('--fixture-trace')
const record = event => appendFileSync(trace, `${JSON.stringify(event)}\n`)
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (request, response) => send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } })
const profile = basename(process.env.CLAUDE_CONFIG_DIR ?? 'default')
const models = mode === 'profile'
  ? [{ value: 'opus', resolvedModel: `profile-${profile}`, displayName: `Profile ${profile}` }]
  : [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
      { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'claude-fable-5-2' },
      { value: 'sonnet', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
      { value: 'haiku', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
    ]
const discovery = ['delayed', 'late-missing', 'late-unsupported', 'replacement', 'provider', 'anthropic', 'budget'].includes(mode)
const gatewayEnv = discovery ? {
  ANTHROPIC_BASE_URL: mode === 'anthropic' ? 'https://api.anthropic.com' : 'http://fixture.invalid',
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: mode === 'budget' ? '50000' : '120',
} : {}
let ready = false

record({ type: 'start', pid: process.pid, cwd: process.cwd(), configDir: process.env.CLAUDE_CONFIG_DIR, safeMode: process.env.CLAUDE_CODE_SAFE_MODE, discoveryOptIn: process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, args: process.argv.slice(2) })
if (mode === 'exit') process.exit(1)
if (mode === 'hang') setInterval(() => {}, 1000)

let pending = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  pending += chunk
  let at
  while ((at = pending.indexOf('\n')) !== -1) {
    const line = pending.slice(0, at)
    pending = pending.slice(at + 1)
    let message
    try { message = JSON.parse(line) } catch { continue }
    record({ type: 'input', message })
    if (message.type !== 'control_request' || mode === 'hang') continue
    if (message.request?.subtype === 'get_settings') {
      if (mode === 'legacy-silent') continue
      if (mode === 'legacy-unsupported') {
        send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'unknown request get_settings' } })
        continue
      }
      reply(message, { effective: {
        env: { ...gatewayEnv, FIXTURE_SENSITIVE: 'fixture-settings-must-not-be-retained', ...(mode === 'provider' ? { CLAUDE_CODE_USE_BEDROCK: '1' } : {}) },
        ...(mode === 'replacement' ? { modelPicker: { replaceBuiltInOptions: true } } : {}),
      } })
      continue
    }
    if (message.request?.subtype === 'list_models') {
      if (mode === 'late-missing') continue
      if (mode === 'late-unsupported') {
        send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'unknown request list_models' } })
        continue
      }
      reply(message, { models: ready ? [...models, { value: 'claude-fixture-discovered', displayName: 'Fixture discovered' }] : models })
      continue
    }
    if (message.request?.subtype !== 'initialize') continue
    if (mode === 'error') {
      send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'models unavailable' } })
      continue
    }
    if (discovery) setTimeout(() => { ready = true }, 80).unref()
    send({ type: 'control_response', response: { subtype: 'success', request_id: 'unrelated-request', response: { models: [{ value: 'wrong-model', displayName: 'Wrong model' }] } } })
    reply(message, { models })
  }
})
