import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as discovery from '../src/host/local-agents/discover.js'
import { ENGINES } from '../src/host/local-agents/engines.js'

async function authFixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-agent-auth-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const write = async (relative, content) => {
    const file = join(home, relative)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
    return file
  }
  const status = async (lines, code = 0) => {
    const script = await write('status.cjs', `process.stderr.write(${JSON.stringify(lines)}); process.exitCode = ${code}\n`)
    return { args: [script] }
  }
  return { home, write, status }
}

const account = { signedIn: true, authMethod: 'account' }
const api = { signedIn: true, authMethod: 'api' }
const unknown = { signedIn: null, authMethod: null }
const signedOut = { signedIn: false, authMethod: null }

test('Codex CLI distinguishes official account sign-in, saved API keys, and explicit logout', async t => {
  const { home, status } = await authFixture(t)
  const check = ENGINES['local-codex-cli'].signedIn
  const options = { home, env: {} }
  const run = async (text, code) => discovery.probeAuth(process.execPath, { ...check, ...(await status(text, code)) }, options)
  assert.deepEqual(await run('Logged in using ChatGPT\n'), account)
  assert.deepEqual(await run('API key configured - fi…re\nAuthentication is checked when you send a request.\n'), api)
  assert.deepEqual(await run('Logged in using an API key\n'), api)
  assert.deepEqual(await run('Not logged in\n', 1), signedOut)
  assert.deepEqual(await run('API key configured - irrelevant\n', 1), unknown)
})

test('Codex reports API when the selected provider is configured independently of official sign-in', async t => {
  const { home, write, status } = await authFixture(t)
  const check = { ...ENGINES['local-codex-cli'].signedIn, ...(await status('Not logged in\n', 1)) }
  const config = `developer_instructions = """
[model_providers."my-gateway"]
requires_openai_auth = true
"""
model_provider = "my-gateway"
[model_providers.other]
experimental_bearer_token = "fixture-unused"
[model_providers."my-gateway"]
base_url = "https://example.test/v1"
requires_openai_auth = false # custom
experimental_bearer_token = "fixture-configured"
`
  await write('.codex/config.toml', config)
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, { home, env: {} }), api)
  const profile = join(home, 'profile')
  const profileOptions = { home, env: {}, extraEnv: { CODEX_HOME: profile }, isolated: true }
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, profileOptions), signedOut)
  await write('profile/config.toml', config.replace('requires_openai_auth = false', 'requires_openai_auth = true'))
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, profileOptions), signedOut)
  await write('profile/config.toml', config.replace('experimental_bearer_token = "fixture-configured"', 'env_key = "OPENAI_API_KEY"'))
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, { ...profileOptions, env: { OPENAI_API_KEY: 'fixture-filtered' } }), unknown)
  await write('profile/config.toml', config.replace('experimental_bearer_token = "fixture-configured"', 'env_key = "CODEX_GATEWAY_TOKEN"'))
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, { ...profileOptions, env: { CODEX_GATEWAY_TOKEN: 'fixture-allowed' } }), api)
  await write('profile/config.toml', config.replace('model_provider = "my-gateway"', 'model_provider = "openai"'))
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, profileOptions), signedOut)
})

test('Gemini distinguishes native API configuration, OAuth credentials, and filtered environment keys', async t => {
  const { home, write } = await authFixture(t)
  const check = ENGINES['local-gemini-cli'].signedIn
  const run = options => discovery.probeAuth(process.execPath, check, { home, platform: 'linux', env: {}, ...options })
  const settings = selectedType => write('.gemini/settings.json', JSON.stringify({ security: { auth: { selectedType } } }))
  await settings('gemini-api-key')
  await write('.gemini/oauth_creds.json', '{"refresh_token":"fixture-account"}')
  assert.deepEqual(await run({ env: { GEMINI_API_KEY: 'fixture-filtered' } }), unknown)
  await write('.gemini/.env', 'GEMINI_API_KEY=fixture-native\n')
  assert.deepEqual(await run(), api)
  await settings('oauth-personal')
  assert.deepEqual(await run(), account)
  await settings('vertex-ai')
  assert.deepEqual(await run(), unknown)
})

test('Gemini checks the selected Keychain item metadata without retrieving a password', async t => {
  const { home, write } = await authFixture(t)
  const check = ENGINES['local-gemini-cli'].signedIn
  let lookups = 0
  const spawnKeychain = (executable, args, options) => {
    lookups++
    assert.equal(executable, '/usr/bin/security')
    assert.deepEqual(args, ['find-generic-password', '-s', 'gemini-cli-api-key', '-a', 'default-api-key'])
    assert.equal(options.stdio, 'ignore')
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', 0))
    return child
  }
  const root = join(home, 'native-home')
  await write('native-home/.gemini/settings.json', '{"security":{"auth":{"selectedType":"gemini-api-key"}}}')
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, { home, platform: 'darwin', env: { GEMINI_CLI_HOME: root }, spawnKeychain }), api)
  assert.deepEqual(await discovery.probeAuth(process.execPath, check, {
    home, platform: 'darwin', env: { GEMINI_CLI_HOME: root, GEMINI_FORCE_FILE_STORAGE: 'true' },
    spawnKeychain,
  }), unknown)
  assert.equal(lookups, 1)
})

test('Claude account and API auth come from typed native status, without exposing the CLI output', async t => {
  const { home, status } = await authFixture(t)
  const check = ENGINES['local-claude-code'].signedIn
  const run = async fields => discovery.probeAuth(process.execPath, { ...check, ...(await status(JSON.stringify(fields))) }, { home, env: {} })
  assert.deepEqual(await run({ loggedIn: true, authMethod: 'claude.ai', email: 'fixture@example.test' }), account)
  assert.deepEqual(await run({ loggedIn: true, authMethod: 'api_key' }), api)
  assert.deepEqual(await run({ loggedIn: false, authMethod: 'none' }), signedOut)
})
