import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { cleanEnv, findExecutable } from '../src/host/local-agents/discover.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install } from '../src/host/local-agents/index.js'
import { LOGIN_PATH_END, LOGIN_PATH_START } from '../src/host/shell-path.js'
import { fakeContext } from './fake-ctx.js'

function writeLauncher(path, model) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/usr/bin/env node
async function main() {
  const lines = require('node:readline').createInterface({ input: process.stdin })
  for await (const line of lines) {
    const { id, method } = JSON.parse(line)
    if (id === undefined) continue
    const result = method === 'model/list' ? { data: [{ id: ${JSON.stringify(model)} }] } : {}
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
}
main()
`, { mode: 0o755 })
}

test('local agents keep discovery, sign-in, model probes and profiles on the selected executable', {
  skip: process.platform === 'win32',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-executable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const route = 'local-codex-cli'
  const profileRoute = `${route}@work`
  const command = 'dsb-mock-codex'
  const inHost = join(root, 'app bin', command)
  const inShell = join(root, "terminal's bin", command)
  const inLogin = join(root, 'noninteractive bin', command)
  const inBanner = join(root, 'banner bin', command)
  const extra = join(root, 'elsewhere', 'another-launcher')
  const fakeShell = join(root, 'mock-shell')
  writeLauncher(inHost, 'host-model')
  writeLauncher(inShell, 'terminal-model')
  writeLauncher(inLogin, 'login-model')
  writeLauncher(inBanner, 'banner-model')
  writeLauncher(extra, 'custom-model')
  const writeShell = ({ interactive } = { interactive: true }) => writeFileSync(fakeShell, `#!/bin/sh
if [ -n "$MO_PATH_TEST_SECRET" ]; then exit 99; fi
if [ "$2" = "-i" ]; then
  ${interactive ? `picked=${JSON.stringify(dirname(inShell))}` : 'exit 1'}
else
  picked=${JSON.stringify(dirname(inLogin))}
fi
printf '%s\\n' "${dirname(inBanner)}" "${LOGIN_PATH_START}" "$picked" "${LOGIN_PATH_END}" "shell output after PATH"
`, { mode: 0o755 })
  writeShell()

  const { PATH, SHELL, MO_PATH_TEST_SECRET } = process.env
  process.env.PATH = [dirname(inHost), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter)
  process.env.SHELL = fakeShell
  process.env.MO_PATH_TEST_SECRET = 'fixture-only'
  t.after(() => {
    if (PATH === undefined) delete process.env.PATH
    else process.env.PATH = PATH
    if (SHELL === undefined) delete process.env.SHELL
    else process.env.SHELL = SHELL
    if (MO_PATH_TEST_SECRET === undefined) delete process.env.MO_PATH_TEST_SECRET
    else process.env.MO_PATH_TEST_SECRET = MO_PATH_TEST_SECRET
  })
  const previous = ENGINES[route]
  ENGINES[route] = { ...previous, command, signIn: `${command} login` }
  t.after(() => { ENGINES[route] = previous })

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  let saveFailure = false
  let saved
  const home = join(root, 'home')
  const rt = {
    ctx, home,
    state: { bots: {}, localAgents: { profiles: [{ baseRoute: route, id: 'work', name: 'Work' }] } },
    save: async () => {
      if (saveFailure) throw new Error('disk unavailable')
      saved = { ...rt.state.localAgents.executables }
    },
  }
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
  })
  const checked = []
  const versions = new Map([[inHost, '0.80.0'], [inShell, '0.173.0'], [extra, '0.200.0']])
  install(rt, {
    probeVersion: async path => ({ ok: true, version: versions.get(path) }),
    probeSignIn: async path => { checked.push(path); return path === inShell },
  })
  const endpoint = (name, body = {}) => rt.localAgentsEndpoint(name, body)
  const row = view => view.detected.find(cli => cli.route === route)
  const models = async route => (await endpoint('local-agent-models', { route })).map(model => model.id)
  const set = path => endpoint('local-agent-executable-set', { route, path })

  const automatic = row(await endpoint('local-agents'))
  assert.equal(automatic.path, inShell)
  assert.equal(findExecutable(command), inHost)
  assert.equal(cleanEnv().PATH.split(delimiter)[0], dirname(inShell))
  assert.equal(automatic.executableOverride, null)
  assert.equal(automatic.signedIn, true)
  assert.equal(automatic.signIn, "'" + inShell.replace("'", "'\\''") + "' login")
  assert.deepEqual(automatic.executables, [
    { path: inShell, version: '0.173.0' },
    { path: inHost, version: '0.80.0' },
  ])
  assert.ok(checked.includes(inShell))
  assert.ok(!checked.includes(inHost))
  assert.ok((await models(route)).includes('terminal-model'))
  assert.ok((await models(profileRoute)).includes('terminal-model'))

  const selected = await set(extra)
  assert.equal(row(selected).path, extra)
  assert.equal(row(selected).signedIn, false)
  assert.equal(row(selected).version, '0.200.0')
  assert.equal(row(selected).executableOverride, extra)
  assert.equal(rt.resolveLocalAgent(route).executable, extra)
  assert.equal(rt.resolveLocalAgent(profileRoute).executable, extra)
  assert.equal(selected.profiles.find(profile => profile.route === profileRoute).path, extra)
  assert.equal(saved[route], extra)
  assert.ok((await models(route)).includes('custom-model'))
  assert.ok((await models(profileRoute)).includes('custom-model'))
  assert.ok(checked.includes(extra))
  writeShell({ interactive: false })
  assert.equal(row(await endpoint('local-agent-refresh')).path, extra)

  for (const invalid of ['codex', dirname(extra), extra + '\n--flag', join(root, 'missing', 'codex')]) {
    await assert.rejects(set(invalid), /absolute path to an executable file/)
  }
  saveFailure = true
  await assert.rejects(set(inHost), /disk unavailable/)
  assert.equal(rt.resolveLocalAgent(route).executable, extra)
  saveFailure = false

  rmSync(extra)
  const unavailable = row(await endpoint('local-agents'))
  assert.equal(unavailable.executableOverride, extra)
  assert.equal(unavailable.available, false)
  assert.equal(unavailable.path, null)
  assert.deepEqual(unavailable.executables.map(cli => cli.path), [inLogin, inHost])
  assert.equal(rt.isLocalAgentInstalled(route), false)
  assert.equal(rt.isLocalAgentInstalled(profileRoute), false)

  const reset = row(await set(null))
  assert.equal(reset.executableOverride, null)
  assert.equal(reset.path, inLogin)
  assert.equal(rt.resolveLocalAgent(profileRoute).executable, inLogin)
  assert.ok((await models(route)).includes('login-model'))

  writeShell()
  assert.equal(row(await endpoint('local-agent-refresh')).path, inShell)
  assert.equal(rt.isLocalAgentInstalled(route), true)
  assert.ok((await models(route)).includes('terminal-model'))
})
