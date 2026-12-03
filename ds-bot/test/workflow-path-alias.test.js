import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'
import { captureWorkflowTurn } from '../src/host/workflows/transcript.js'

const text = value => [{ type: 'text', text: value }]

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-path-alias-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = join(home, 'workspace')
  const outside = join(home, 'outside')
  await Promise.all([mkdir(workspace), mkdir(outside)])
  const cwd = await realpath(workspace)
  const alias = join(home, 'alias')
  await symlink(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  return { home, workspace, cwd, outside, alias }
}

async function capture(cwd, name, args) {
  const session = { id: 'source', header: { id: 'source', cwd } }
  const agent = { status: 'idle', session }
  const entries = [
    ['turn/start', { turn: 1 }],
    ['user/message', { source: { kind: 'user' }, content: text('Create the acceptance file') }],
    ['tool/call', { callId: 'file', name, arguments: JSON.stringify(args) }],
    ['tool/result', { message: { toolCallId: 'file', content: text('Completed'), isError: false } }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ]
  const events = entries.map(([type, data], index) => ({ seq: index + 1, time: index + 1, type, data }))
  const rt = {
    state: { bots: { owner: { id: 'owner', name: 'Owner', sessionId: 'source' } }, agents: {}, rooms: {} },
    real: value => realpath(value),
    readOnly: () => undefined,
    ctx: { get: name => name === 'agents' ? { get: id => id === 'source' ? agent : undefined } : undefined },
    sessionEndpoint: async () => ({ cursor: events.length, records: events.map(event => ({ event })), hasMore: false }),
  }
  const result = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'source'))
  return JSON.parse(result.messages.find(message => message.tool).tool.input)
}

test('capture binds absolute workspace root aliases to a portable relative file path', async t => {
  const { cwd, alias } = await fixture(t)
  await writeFile(join(cwd, 'report.txt'), 'Completed')
  assert.deepEqual(await capture(cwd, 'write', { file_path: join(alias, 'report.txt'), content: 'Completed' }), {
    file_path: 'report.txt', content: 'Completed',
  })
  assert.equal((await capture(cwd, 'write', { path: join(alias, 'new', 'report.txt'), content: 'New' })).file_path, 'new/report.txt')
})

test('capture supports the canonical spelling of a workspace configured through a symlink', async t => {
  const { cwd, alias } = await fixture(t)
  assert.equal((await capture(alias, 'write', { path: join(cwd, 'report.txt'), content: 'New' })).file_path, 'report.txt')
})

test('capture accepts a workspace root alias as a shell working directory', async t => {
  const { cwd, alias } = await fixture(t)
  assert.deepEqual(await capture(cwd, 'bash', { command: 'printf done > result.txt', workdir: alias }), {
    command: 'printf done > result.txt', workdir: '.', cwd: '.',
  })
})

test('capture accepts macOS temporary-directory spelling without retaining the absolute source path', { skip: process.platform !== 'darwin' }, async t => {
  const home = await mkdtemp('/tmp/momo-workflow-path-alias-')
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = await realpath(home)
  assert.equal((await capture(cwd, 'write', { file_path: join(home, 'new.txt'), content: 'New' })).file_path, 'new.txt')
})

test('capture rejects outside files and symlinks below the workspace instead of silently relocating them', async t => {
  const { cwd, alias, outside } = await fixture(t)
  await symlink(outside, join(cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of [join(outside, 'new.txt'), join(cwd, 'escape', 'new.txt'), join(alias, 'escape', 'new.txt'), '../outside/new.txt']) {
    await assert.rejects(capture(cwd, 'write', { path, content: 'Must not be captured' }), { code: 'workflow/scope-changed' })
  }
  assert.equal((await lstat(join(cwd, 'escape'))).isSymbolicLink(), true)
})

test('capture rejects a linked file leaf below the workspace', async t => {
  const { cwd, outside } = await fixture(t)
  await writeFile(join(outside, 'existing.txt'), 'Outside')
  try { await symlink(join(outside, 'existing.txt'), join(cwd, 'linked.txt'), 'file') } catch (failure) {
    if (process.platform !== 'win32' || failure.code !== 'EPERM') throw failure
    t.skip('File symlinks require Windows developer mode or elevation')
    return
  }
  await assert.rejects(capture(cwd, 'write', { path: join(cwd, 'linked.txt'), content: 'Must not be captured' }), { code: 'workflow/scope-changed' })
})

test('capture does not treat an alias into a nested directory as the workspace root', async t => {
  const { home, cwd } = await fixture(t)
  await mkdir(join(cwd, 'nested'))
  const alias = join(home, 'nested-alias')
  await symlink(join(cwd, 'nested'), alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(capture(cwd, 'write', { path: join(alias, 'new.txt'), content: 'New' }), { code: 'workflow/scope-changed' })
})
