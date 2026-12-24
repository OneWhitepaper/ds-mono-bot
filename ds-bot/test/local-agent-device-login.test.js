import { strict as assert } from 'node:assert'
import test from 'node:test'
import { createCodexDeviceLogin } from '../src/host/local-agents/device-login.js'

const route = 'local-codex-cli@isolated'
const profileDir = '/mock/codex-profile'
const target = { executable: 'fixture-codex', spec: { profileDir, env: { CODEX_HOME: profileDir } } }
const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture() {
  const calls = []
  const changes = []
  const stops = []
  const login = createCodexDeviceLogin({
    beforeChange: async () => {},
    verify: async (routeId, signedIn) => routeId === route && typeof signedIn === 'boolean',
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
  assert.deepEqual(login.change(route, target, true), { state: 'starting' })
  assert.deepEqual(login.change(route, target, true), { state: 'starting' })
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
  login.change(route, target, true)
  await flush()
  assert.deepEqual(login.cancel(route), { state: 'cancelled' })
  await flush()
  assert.equal(stops[0], calls[0].options.signal)
  assert.deepEqual(changes, [])
  login.change(route, target, false)
  await flush()
  assert.deepEqual(calls[1].args, ['logout'])
  assert.deepEqual(login.cancel(route), { state: 'signing-out' })
  calls[1].settle({ ok: true })
  await flush()
  assert.deepEqual(login.view(route), { state: 'signed-out' })
  assert.deepEqual(changes, [route])
  login.change(route, target, true)
  await flush()
  await login.dispose()
  assert.equal(stops[1], calls[2].options.signal)
})
