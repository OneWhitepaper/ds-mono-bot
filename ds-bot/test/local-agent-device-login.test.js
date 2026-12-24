import { strict as assert } from 'node:assert'
import test from 'node:test'
import { createManagedLogin } from '../src/host/local-agents/device-login.js'

const route = 'local-codex-cli@isolated'
const profileDir = '/mock/codex-profile'
const target = { executable: 'fixture-codex', spec: { profileDir, env: { CODEX_HOME: profileDir } } }
const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture() {
  const calls = []
  const changes = []
  const stops = []
  const login = createManagedLogin({
    beforeChange: async () => {},
    verify: async (routeId, signedIn) => typeof routeId === 'string' && typeof signedIn === 'boolean',
    afterChange: async routeId => { changes.push(routeId) },
    runCommand(executable, args, options) {
      return new Promise(resolve => {
        const cancel = () => { stops.push(options.signal); resolve({ ok: false }) }
        options.signal.addEventListener('abort', cancel, { once: true })
        calls.push({
          executable, args, options,
          settle(result) {
            options.signal.removeEventListener('abort', cancel)
            resolve(result)
          },
        })
      })
    },
  })
  return { calls, changes, stops, login }
}

test('managed Codex sign-in exposes only a trusted device page and code, then validates that route', async () => {
  const { calls, changes, login } = fixture()
  assert.deepEqual(login.change(route, target, 'device', true), { state: 'starting' })
  assert.deepEqual(login.change(route, target, 'device', true), { state: 'starting' })
  await flush()
  assert.equal(calls.length, 1)
  const [{ args, options, settle }] = calls
  assert.deepEqual(args, ['login', '--device-auth'])
  assert.equal(options.env.CODEX_HOME, profileDir)
  assert.equal(options.spawnOptions.cwd, profileDir)
  options.onStdout('https://other.invalid/codex/device\n')
  options.onStderr('Enter this one-time code (expires in 15 minutes)\n')
  options.onStderr('ABCD-')
  options.onStderr('EFGHI\n')
  assert.deepEqual(login.view(route), { state: 'starting' })
  options.onStdout('https://auth.openai.com/codex/device?access_token=fixture-only\n')
  assert.deepEqual(login.view(route), { state: 'starting' })
  options.onStdout('https://auth.openai.com/codex/device\n')
  assert.deepEqual(login.view(route), { state: 'waiting', url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGHI' })
  settle({ ok: true })
  await flush()
  assert.deepEqual(login.view(route), { state: 'done' })
  assert.deepEqual(changes, [route])
  assert.equal(login.busy(route), false)
  await login.dispose()
})

test('cancel and disposal stop the profile process and sign-out calls the CLI with no credentials', async () => {
  const { calls, changes, stops, login } = fixture()
  login.change(route, target, 'device', true)
  await flush()
  assert.deepEqual(login.cancel(route), { state: 'cancelled' })
  await flush()
  assert.equal(stops[0], calls[0].options.signal)
  assert.deepEqual(changes, [])
  login.change(route, target, 'device', false)
  await flush()
  assert.deepEqual(calls[1].args, ['logout'])
  assert.deepEqual(login.cancel(route), { state: 'signing-out' })
  calls[1].settle({ ok: true })
  await flush()
  assert.deepEqual(login.view(route), { state: 'signed-out' })
  assert.deepEqual(changes, [route])
  login.change(route, target, 'device', true)
  await flush()
  await login.dispose()
  assert.equal(stops[1], calls[2].options.signal)
})

test('Claude browser sign-in only publishes authorization data and passes one code directly to the CLI', async () => {
  const { calls, login } = fixture()
  const spec = { profileDir, env: { CLAUDE_CONFIG_DIR: profileDir } }
  login.change(route, { executable: 'fixture-claude', spec }, 'claude', true)
  await flush()
  const [{ args, options, settle }] = calls
  assert.deepEqual(args, ['auth', 'login'])
  assert.equal(options.env.CLAUDE_CONFIG_DIR, profileDir)
  const page = 'https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A45123%2Fcallback&code_challenge=challenge&code_challenge_method=S256&state=fixture'
  const written = []
  const stdin = { write: value => written.push(value), end: () => written.push('end') }
  for (const url of [page + '&access_token=fixture', page.replace('localhost', 'evil.test'), page + '&%63ode=fixture']) {
    options.onStdout(url + '\n', stdin)
    assert.deepEqual(login.view(route), { state: 'starting' })
  }
  options.onStderr(page + '\n', stdin)
  assert.deepEqual(login.view(route), { state: 'waiting', url: page, acceptsCode: false })
  assert.equal(login.submit(route, 'fixture-code'), undefined)
  options.onStderr('Paste code here if prompted: ', stdin)
  assert.equal(login.view(route).acceptsCode, true)
  assert.equal(login.submit(route, 'fixture\ncode'), undefined)
  assert.deepEqual(login.submit(route, 'fixture-code#state'), { state: 'submitting' })
  assert.equal(login.submit(route, 'fixture-code'), undefined)
  assert.deepEqual(written, ['fixture-code#state\n', 'end'])
  settle({ ok: true })
  await flush()
  assert.deepEqual(login.view(route), { state: 'done' })
  await login.dispose()
})

test('Grok device sign-in does not surface a token or trust a lookalike host', async () => {
  const { calls, login } = fixture()
  login.change(route, target, 'grok', true)
  await flush()
  const [{ args, options, settle }] = calls
  assert.deepEqual(args, ['login', '--device-auth'])
  options.onStderr('https://accounts.x.ai.example.test/activate?user_code=TEST-0000\n')
  options.onStderr('https://accounts.x.ai/activate?user_code=TEST-0000&device_code=fixture\n')
  assert.deepEqual(login.view(route), { state: 'starting' })
  options.onStdout('https://accounts.x.ai/activate?user_code=TEST-0000\n')
  assert.deepEqual(login.view(route), { state: 'waiting', url: 'https://accounts.x.ai/activate', code: 'TEST-0000' })
  settle({ ok: true })
  await flush()
  assert.deepEqual(login.view(route), { state: 'done' })
  await login.dispose()
})

for (const [globalRoute, start, stop] of [
  ['local-cursor-cli', ['login'], ['logout']],
  ['local-devin-cli', ['auth', 'login'], ['auth', 'logout']],
  ['local-antigravity', ['login'], ['logout']],
]) {
  test(`${globalRoute} launches the native browser flow without handling authorization data`, async () => {
    const { calls, changes, login } = fixture()
    login.change(globalRoute, target, 'browser', true)
    await flush()
    const [{ args, options, settle }] = calls
    assert.deepEqual(args, start)
    assert.equal(options.onStdout, undefined)
    assert.equal(options.onStderr, undefined)
    assert.deepEqual(login.view(globalRoute), { state: 'waiting' })
    assert.equal(login.submit(globalRoute, 'mock-code'), undefined)
    settle({ ok: true })
    await flush()
    assert.deepEqual(login.view(globalRoute), { state: 'done' })
    login.change(globalRoute, target, 'browser', false)
    await flush()
    assert.deepEqual(calls[1].args, stop)
    calls[1].settle({ ok: true })
    await flush()
    assert.deepEqual(login.view(globalRoute), { state: 'signed-out' })
    assert.deepEqual(changes, [globalRoute, globalRoute])
    await login.dispose()
  })
}
