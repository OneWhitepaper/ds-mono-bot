import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/capability-center.js'

const skill = (name, source = 'bundled', provider = 'bundled', extra = {}) => ({
  name, description: `${name} instructions`, source, provider,
  invocation: { modelInvocable: true, userInvocable: true }, ...extra,
})

function fixture(options) {
  const bot = { id: 'writer', name: 'Writer', sessionId: 'bot-session', capabilities: ['shared', 'echo'], packs: ['on-demand'],
    segments: [{ sessionId: 'old-part' }], conversations: [
      { id: 'conversation', title: 'Project', sessionId: 'conversation-session' },
      { id: 'archived', title: 'Archived', sessionId: 'archived-conversation', archived: true },
    ], tasks: [{ id: 'task', sessionId: 'task-session', status: 'running' }] }
  const ordinary = { id: 'agent', name: 'MoMo agent', sessions: ['agent-session', 'archived-agent'], retiredSessions: ['retired-agent'] }
  const definitions = [
    { name: 'shared', kind: 'skill', description: 'shared instructions', content: 'Be precise.', createdBy: null },
    { name: 'echo', kind: 'mcp', description: 'Echo server', transport: 'stdio', command: 'node', args: [], env: {}, approved: true },
    { name: 'on-demand', kind: 'pack', description: 'On demand', items: ['echo'] },
  ]
  const globalSkills = [skill('echo'), skill('project-skill', 'project-agents', 'filesystem', { path: '/work/project/.agents/skills/project-skill/SKILL.md' })]
  const catalog = { skills: globalSkills, complete: true }
  const agents = new Map()
  const seen = { resolved: [], snapshots: [], gets: [], tools: [], native: [], plugins: [] }
  const skills = {
    snapshot: async options => { seen.snapshots.push(options); return catalog },
    get: async (name, options) => { seen.gets.push([name, options]); return { ...catalog.skills.find(row => row.name === name), content: `Body of ${name}` } },
  }
  const tools = { definitions: scope => { seen.tools.push(scope); return scope.visibleTools ?? [] } }
  const ctx = {
    get: name => ({ skills, tools })[name],
    workspaceRegistry: { archivedSessionIds: ['archived-agent'] },
  }
  for (const id of ['bot-session', 'conversation-session', 'agent-session']) {
    const agent = { id, session: { id, header: { cwd: id === 'agent-session' ? '/work/agent' : '/work/project' } }, ctx, visibleTools: [] }
    agents.set(id, agent)
  }
  const plugin = { id: 'echo', name: 'echo', kind: 'mcp', description: 'Plugin echo', installed: true, enabled: true, desired: true, active: true,
    status: 'ready', toolPrefixes: ['mcp__plugin-echo__'], offFor: [], sourceName: 'Custom', custom: true, mcp: { transport: 'stdio', command: 'node' } }
  const rt = {
    ctx, state: { bots: { writer: bot }, agents: { agent: ordinary }, rooms: {} },
    load: async () => {}, readOnly: () => undefined,
    botOf: id => id === bot.id ? bot : undefined,
    agentOf: id => ordinary.sessions.includes(id) ? ordinary : undefined,
    chatOf: () => bot.sessionId,
    selfOf: id => ['bot-session', 'conversation-session', 'old-part', 'task-session'].includes(id) ? bot.id : undefined,
    isBotSession: id => ['bot-session', 'conversation-session', 'task-session'].includes(id),
    roomOwners: new Map([['group-session', 'room']]), taskOwners: new Map([['task-session', { botId: bot.id }]]), pastOwners: new Map([['old-part', { botId: bot.id }]]),
    resolveAgent: async id => { seen.resolved.push(id); return agents.get(id) },
    capabilityLibraryView: () => definitions,
    capabilityStatusesView: () => ({ writer: { shared: { state: 'ready' }, echo: { state: 'ready' } } }),
    pluginEndpoint: async (action, body) => {
      if (action !== 'list') throw new Error('Unknown plugin operation.')
      seen.plugins.push([action, body])
      return { plugins: [plugin], catalog: { errors: [] } }
    },
    redactSecrets: value => String(value).replaceAll('fixture-secret', '[redacted]'),
  }
  install(rt, options)
  const endpoint = (...args) => {
    assert.equal(typeof rt.capabilityCenterEndpoint, 'function', 'install exposes the capability center endpoint')
    return rt.capabilityCenterEndpoint(...args)
  }
  return { rt, endpoint, seen, catalog, agents, definitions, plugin, bot, skills }
}

test('overview retains distinct owners and never promotes installed items to session readiness', async () => {
  const { endpoint, seen } = fixture()
  const view = await endpoint('list', {})
  assert.equal(view.currentContext, null)
  assert.deepEqual(view.contexts.map(row => [row.sessionId, row.kind, row.botId]), [
    ['bot-session', 'bot', 'writer'], ['conversation-session', 'bot', 'writer'], ['agent-session', 'agent', undefined],
  ])
  assert.equal(new Set(view.items.map(row => row.id)).size, view.items.length)
  assert.deepEqual(view.items.filter(row => row.name === 'echo').map(row => row.owner).sort(), ['capability', 'plugin', 'skill'])
  assert.equal(view.items.some(row => row.status === 'ready'), false)
  assert.equal(view.items.find(row => row.name === 'project-skill').origin, 'workspace')
  assert.equal(view.items.find(row => row.owner === 'skill').editable, false)
  assert.deepEqual(seen.resolved, [])
  assert.equal(seen.snapshots[0].scope, undefined)
  assert.equal(seen.snapshots[0].cwd, undefined)
})

test('selected Bot uses the actual Agent scope and cwd and requires session-specific readiness evidence', async () => {
  const { endpoint, seen, catalog, agents } = fixture()
  const agent = agents.get('conversation-session')
  catalog.skills.push(skill('shared', 'runtime', 'runtime', { description: 'shared instructions' }))
  agent.visibleTools = [{ name: 'skill' }, { name: 'mcp__echo__send' }, { name: 'mcp__plugin-echo__list' }]
  const signal = new AbortController().signal
  const view = await endpoint('list', { sessionId: 'conversation-session' }, signal)
  assert.equal(view.currentContext.sessionId, 'conversation-session')
  assert.equal(seen.snapshots[0].scope, agent)
  assert.equal(seen.snapshots[0].cwd, '/work/project')
  assert.equal(seen.snapshots[0].signal, signal)
  assert.equal(seen.tools[0], agent)
  assert.equal(view.items.find(row => row.id === 'capability:shared').status, 'unknown')
  assert.equal(view.items.find(row => row.id === 'capability:echo').status, 'ready')
  assert.equal(view.items.find(row => row.id === 'capability:on-demand').mode, 'catalog')
  assert.equal(view.items.find(row => row.owner === 'plugin').status, 'ready')
  agent.visibleTools = []
  catalog.skills = catalog.skills.filter(row => row.name !== 'shared')
  const absent = await endpoint('list', { sessionId: 'conversation-session' })
  assert.notEqual(absent.items.find(row => row.id === 'capability:echo').status, 'ready', 'Bot-wide ready state cannot prove this session has tools')
  assert.notEqual(absent.items.find(row => row.id === 'capability:shared').status, 'ready')
})

test('ordinary Agent catalogs never imply Bot team assignment', async () => {
  const { endpoint, seen, agents } = fixture()
  const view = await endpoint('list', { sessionId: 'agent-session' })
  assert.equal(view.currentContext.kind, 'agent')
  assert.equal(seen.snapshots[0].scope, agents.get('agent-session'))
  assert.equal(seen.snapshots[0].cwd, '/work/agent')
  const shared = view.items.find(row => row.id === 'capability:shared')
  assert.equal(shared.mode, 'off')
  assert.notEqual(shared.status, 'ready')
  assert.match(shared.reason, /Bot|team/i)
})

test('foreign, archived, task and previous-part sessions are refused before resolution', async () => {
  const { endpoint, seen } = fixture()
  for (const sessionId of ['foreign', 'archived-agent', 'retired-agent', 'archived-conversation', 'task-session', 'old-part', 'group-session']) {
    await assert.rejects(endpoint('list', { sessionId }), { code: 'bot/not-found' })
    await assert.rejects(endpoint('read', { sessionId, id: 'capability:shared' }), { code: 'bot/not-found' })
  }
  assert.deepEqual(seen.resolved, [])
  assert.deepEqual(seen.snapshots, [])
})

test('a local-agent route keeps the catalog honest about the CLI capability boundary', async () => {
  const { endpoint, rt, agents, catalog, seen } = fixture()
  rt.isLocalAgentSession = id => id === 'bot-session'
  agents.get('bot-session').visibleTools = [{ name: 'mcp__echo__send' }]
  catalog.skills.push(skill('shared', 'runtime', 'runtime'))
  const view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.items.some(row => row.status === 'ready'), false)
  assert.match(view.warnings.join(' '), /CLI|local agent/i)
  assert.deepEqual(seen.resolved, [])
})

test('partial and failed discovery remain incomplete and error output is sanitized', async () => {
  const { endpoint, catalog, rt, skills } = fixture()
  catalog.complete = false
  let view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.complete, false)
  assert.match(view.warnings.join(' '), /incomplete/i)
  assert.ok(view.items.some(row => row.owner === 'skill'))
  skills.snapshot = async () => { throw new Error('provider failed with fixture-secret') }
  rt.pluginEndpoint = async () => { throw new Error('fixture-secret') }
  view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.complete, false)
  assert.ok(view.items.some(row => row.owner === 'capability'))
  assert.equal(JSON.stringify(view).includes('fixture-secret'), false)
})

test('skill previews are validated against the current winning catalog and use the same scope', async () => {
  const { endpoint, seen, agents, catalog } = fixture()
  const view = await endpoint('list', { sessionId: 'agent-session' })
  const row = view.items.find(item => item.name === 'project-skill')
  const detail = await endpoint('read', { sessionId: 'agent-session', id: row.id })
  assert.equal(detail.content, 'Body of project-skill')
  assert.equal(detail.path, '/work/project/.agents/skills/project-skill/SKILL.md')
  assert.equal(detail.editable, false)
  assert.equal(seen.gets[0][1].scope, agents.get('agent-session'))
  assert.equal(seen.gets[0][1].cwd, '/work/agent')
  catalog.skills = catalog.skills.filter(item => item.name !== 'project-skill')
  await assert.rejects(endpoint('read', { sessionId: 'agent-session', id: row.id }), { code: 'bot/not-found' })
  await assert.rejects(endpoint('read', { id: 'skill:../../private/SKILL.md' }), { code: 'bot/not-found' })
  assert.equal(seen.gets.length, 1)
})

test('shared previews redact known secrets and MCP tools expose names only', async () => {
  const { endpoint, definitions, agents } = fixture()
  definitions[0].content = 'Do not print fixture-secret.'
  definitions[1].env = { PRIVATE_TOKEN: 'fixture-secret' }
  agents.get('bot-session').visibleTools = [{ name: 'mcp__echo__send', description: 'fixture-secret', inputSchema: { default: 'fixture-secret' } }]
  const shared = await endpoint('read', { id: 'capability:shared' })
  assert.equal(shared.content, 'Do not print [redacted].')
  const detail = await endpoint('read', { sessionId: 'bot-session', id: 'capability:echo' })
  assert.deepEqual(detail.tools, ['mcp__echo__send'])
  assert.equal(JSON.stringify(detail).includes('fixture-secret'), false)
})

test('remote callers and read-only writes or diagnostics are rejected locally', async () => {
  const { endpoint, seen, rt } = fixture()
  await assert.rejects(endpoint('list', {}, undefined, { remote: true }), { code: 'bot/refused' })
  await assert.rejects(endpoint('read', { id: 'capability:shared' }, undefined, { remote: true }), { code: 'bot/refused' })
  assert.deepEqual(seen.plugins, [])
  rt.readOnly = () => 'The team is open elsewhere.'
  const view = await endpoint('list', {})
  assert.equal(view.items.some(row => row.editable || row.removable), false)
  for (const action of ['mcp-save', 'mcp-toggle', 'mcp-delete', 'mcp-probe', 'mcp-restart']) {
    await assert.rejects(endpoint(action, { id: 'native-mcp:echo' }), { code: 'bot/read-only' })
  }
  assert.deepEqual(seen.native, [])
})

test('invalid requests and aborted discovery do not escape bounded local reads', async () => {
  const { endpoint, seen } = fixture()
  await assert.rejects(endpoint('list', { sessionId: 123 }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('read', { id: 'x'.repeat(1025) }), { code: 'bot/invalid' })
  await assert.rejects(endpoint('mcp-delete', { id: 'capability:echo' }), { code: 'bot/refused' })
  await assert.rejects(endpoint('delete', { id: 'capability:echo' }), { code: 'bot/invalid' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(endpoint('list', {}, controller.signal), { name: 'AbortError' })
  assert.deepEqual(seen.resolved, [])
})

test('learned origin requires saved learning evidence and preserves ordinary user skills', async () => {
  const { endpoint, rt, definitions } = fixture()
  definitions[0].createdBy = 'writer'
  let view = await endpoint('list', {})
  assert.equal(view.items.find(row => row.id === 'capability:shared').origin, 'user')
  rt.learningLearnedView = () => ({ writer: ['shared'] })
  view = await endpoint('list', {})
  assert.equal(view.items.find(row => row.id === 'capability:shared').origin, 'learned')
  assert.equal(view.items.find(row => row.id === 'capability:echo').origin, 'user')
})

test('a replacement skill cannot be previewed through an old source identity', async () => {
  const { endpoint, skills } = fixture()
  const view = await endpoint('list', {})
  const row = view.items.find(item => item.name === 'project-skill')
  skills.get = async name => ({ ...skill(name, 'runtime', 'another-plugin'), content: 'A replacement body' })
  await assert.rejects(endpoint('read', { id: row.id }), { code: 'bot/not-found' })
})

test('skill invocation policy and shadowing do not overstate shared skill readiness', async () => {
  const { endpoint, catalog } = fixture()
  catalog.skills.push(skill('shared', 'project-agents', 'filesystem', { description: 'shared instructions' }))
  catalog.skills.push(skill('manual', 'bundled', 'bundled', { invocation: { modelInvocable: false, userInvocable: true } }))
  const view = await endpoint('list', { sessionId: 'bot-session' })
  assert.notEqual(view.items.find(row => row.id === 'capability:shared').status, 'ready')
  assert.notEqual(view.items.find(row => row.name === 'manual').status, 'ready')
})

test('discovery failures cannot leave malformed partial response shapes or leak preview errors', async () => {
  const { endpoint, skills } = fixture()
  skills.snapshot = async () => ({ complete: true })
  const view = await endpoint('list', {})
  assert.equal(view.complete, false)
  assert.ok(view.items.some(row => row.owner === 'capability'))
  skills.snapshot = async () => ({ complete: true, skills: [skill('broken')] })
  skills.get = async () => { throw new Error('fixture-secret from a provider') }
  const row = (await endpoint('list', {})).items.find(item => item.owner === 'skill')
  await assert.rejects(endpoint('read', { id: row.id }), failure => failure.message.includes('[redacted]') && !failure.message.includes('fixture-secret'))
})

test('registered conditional tools are not reported as executable outside step admission', async () => {
  const { endpoint, rt, agents } = fixture()
  const agent = agents.get('bot-session')
  agent.visibleTools = [{ name: 'mcp__echo__send' }]
  const tools = rt.ctx.get('tools')
  tools.executable = () => undefined
  const row = (await endpoint('list', { sessionId: 'bot-session' })).items.find(item => item.id === 'capability:echo')
  assert.notEqual(row.status, 'ready')
  assert.deepEqual((await endpoint('read', { sessionId: 'bot-session', id: row.id })).tools, [])
})

test('a mismatched resolved Agent never supplies another session catalog', async () => {
  const { endpoint, rt, seen, agents } = fixture()
  rt.resolveAgent = async () => agents.get('agent-session')
  const view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.complete, false)
  assert.equal(view.items.some(row => row.owner === 'skill' || row.status === 'ready'), false)
  assert.deepEqual(seen.snapshots, [])
  assert.deepEqual(seen.tools, [])
})

function nativeServices(rt, seen, name = 'global') {
  const config = { transport: 'stdio', command: 'fixture-server', enabled: true }
  const namespace = 'fixture-mcp-settings'
  const settings = { writable: true,
    describe: () => [{ ns: namespace, value: { servers: { [name]: config } }, user: { servers: { [name]: config } }, base: { servers: {} }, revision: 7 }],
    mutate: async () => { seen.native.push('mutate') },
  }
  const manager = {
    list: () => [{ name, configured: true, status: { state: 'connected' } }],
    probe: async () => { seen.native.push('probe'); return { ok: true, toolNames: ['inspect'], truncated: false, durationMs: 1, closeConfirmed: true } },
    restart: async () => { seen.native.push('restart') },
  }
  const get = rt.ctx.get
  const services = { settings, mcpManager: manager, configEditor: { entries: () => [{ options: { id: namespace, name: '@deepseek-ai/dsh-mcp-manager' } }] } }
  rt.ctx.get = key => services[key] ?? get(key)
  return services
}

test('native catalog revisions and distinct owner identities survive passive aggregation', async () => {
  const { endpoint, rt, seen } = fixture()
  nativeServices(rt, seen, 'echo')
  const view = await endpoint('list', {})
  assert.equal(view.nativeMcpAvailable, true)
  assert.equal(view.nativeMcpNamespace, 'fixture-mcp-settings')
  assert.equal(view.nativeMcpRevision, 7)
  assert.deepEqual(view.items.filter(row => row.name === 'echo').map(row => row.owner).sort(), ['capability', 'native-mcp', 'plugin', 'skill'])
  assert.equal(view.items.find(row => row.id === 'native-mcp:echo').status, 'configured')
  assert.deepEqual(seen.native, [])
})

test('native MCP readiness requires visible tools in the selected ordinary Agent', async () => {
  const { endpoint, rt, seen, agents } = fixture()
  nativeServices(rt, seen)
  let row = (await endpoint('list', { sessionId: 'agent-session' })).items.find(item => item.id === 'native-mcp:global')
  assert.equal(row.status, 'unknown')
  agents.get('agent-session').visibleTools = [{ name: 'mcp__global__inspect' }]
  row = (await endpoint('list', { sessionId: 'agent-session' })).items.find(item => item.id === 'native-mcp:global')
  assert.equal(row.status, 'ready')
  const detail = await endpoint('read', { sessionId: 'agent-session', id: row.id })
  assert.deepEqual(detail.tools, ['mcp__global__inspect'])
  assert.equal(detail.revision, 7)
  assert.deepEqual(seen.native, [])
})

test('overlapping MCP namespaces never prove two owners ready from the same tool', async () => {
  const { endpoint, rt, seen, agents } = fixture()
  nativeServices(rt, seen, 'echo')
  agents.get('bot-session').visibleTools = [{ name: 'mcp__echo__inspect' }]
  const view = await endpoint('list', { sessionId: 'bot-session' })
  for (const id of ['capability:echo', 'native-mcp:echo']) {
    const row = view.items.find(item => item.id === id)
    assert.equal(row.status, 'unknown')
    assert.match(row.reason, /namespace|source/i)
  }
  assert.deepEqual(seen.native, [])
})

test('provider error codes and cancellation messages cannot leak secret text', async () => {
  const { endpoint, skills } = fixture()
  const row = (await endpoint('list', {})).items.find(item => item.owner === 'skill')
  skills.get = async () => { throw Object.assign(new Error('failed with fixture-secret'), { code: 'fixture-secret' }) }
  await assert.rejects(endpoint('read', { id: row.id }), failure => !JSON.stringify({ code: failure.code, message: failure.message }).includes('fixture-secret'))
  skills.get = async () => { throw Object.assign(new Error('cancelled with fixture-secret'), { name: 'AbortError' }) }
  await assert.rejects(endpoint('read', { id: row.id }), failure => failure.name === 'AbortError' && !failure.message.includes('fixture-secret'))
})

test('native diagnostic tool results remain separate from current session tools', async () => {
  const { endpoint, rt, seen } = fixture()
  nativeServices(rt, seen)
  await endpoint('mcp-probe', { id: 'native-mcp:global' })
  const detail = await endpoint('read', { sessionId: 'agent-session', id: 'native-mcp:global' })
  assert.equal(detail.status, 'unknown')
  assert.deepEqual(detail.tools, [{ name: 'inspect' }])
  assert.deepEqual(detail.activeTools, [])
  assert.deepEqual(seen.native, ['probe'])
})

test('oversized skill previews fail instead of importing silently truncated instructions', async () => {
  const { endpoint, skills, catalog, definitions } = fixture()
  const row = (await endpoint('list', {})).items.find(item => item.owner === 'skill')
  skills.get = async () => ({ ...catalog.skills[0], content: 'x'.repeat(250_001) })
  await assert.rejects(endpoint('read', { id: row.id }), { code: 'bot/refused' })
  definitions[0].content = 'x'.repeat(250_001)
  await assert.rejects(endpoint('read', { id: 'capability:shared' }), { code: 'bot/refused' })
})

test('the catalog consumes the actual Bot plugin list public interface and shape', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-capability-catalog-'))
  const ctx = fakeContext({ services: { skills: { snapshot: async () => ({ skills: [], complete: true }) } } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false,
    pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    pluginDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  t.after(async () => { await ctx.dispose(); await rm(home, { recursive: true, force: true }) })
  await rt.load()
  rt.state.plugins.custom['mcp:fixture'] = { id: 'mcp:fixture', kind: 'mcp', name: 'Fixture MCP', custom: true,
    install: { mcp: { transport: 'stdio', command: 'fixture-server' } } }
  rt.state.plugins.enabled['mcp:fixture'] = false
  const source = await rt.pluginEndpoint('list')
  assert.ok(source.plugins.some(row => row.id === 'mcp:fixture' && row.installed))
  const view = await rt.capabilityCenterEndpoint('list')
  assert.ok(view.items.some(row => row.owner === 'plugin' && row.sourceId === 'mcp:fixture'))
  assert.equal(view.warnings.some(warning => warning.includes('Bot plugin MCP catalog is unavailable')), false)
})

test('skill origins distinguish configured custom providers from user and bundled sources', async () => {
  const { endpoint, catalog } = fixture()
  catalog.skills = [
    skill('dsh-doc', 'custom', 'dsh-doc'), skill('runtime-entry', 'runtime', 'runtime'),
    skill('user-entry', 'user-dsh', 'filesystem'), skill('agent-entry', 'user-agents', 'filesystem'),
    skill('workspace-entry', 'project-agents', 'filesystem'), skill('bundled-entry', 'bundled', 'bundled'),
  ]
  const view = await endpoint('list', {})
  assert.deepEqual(view.items.filter(row => row.owner === 'skill').map(row => [row.name, row.origin]), [
    ['dsh-doc', 'plugin'], ['runtime-entry', 'plugin'], ['user-entry', 'user'], ['agent-entry', 'user'],
    ['workspace-entry', 'workspace'], ['bundled-entry', 'builtin'],
  ])
})

test('registry skills require an executable model loader and never bypass unobservable loader filters', async () => {
  const { endpoint, agents, rt, catalog } = fixture()
  catalog.skills.push(skill('shared', 'runtime', 'runtime', { description: 'shared instructions' }))
  let view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.items.find(row => row.owner === 'skill').status, 'unavailable')
  assert.notEqual(view.items.find(row => row.id === 'capability:shared').status, 'ready')
  agents.get('bot-session').visibleTools = [{ name: 'skill' }]
  const tools = rt.ctx.get('tools')
  tools.executable = name => name === 'skill' ? { name: 'skill' } : undefined
  view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.items.find(row => row.owner === 'skill').status, 'unknown')
  assert.match(view.items.find(row => row.owner === 'skill').reason, /loader|filter/i)
  tools.executable = () => undefined
  view = await endpoint('list', { sessionId: 'bot-session' })
  assert.equal(view.items.find(row => row.owner === 'skill').status, 'unavailable')
})

test('selected catalog reads the passive effective working directory instead of the immutable header', async () => {
  const { endpoint, rt, seen, agents } = fixture()
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'workingDirectory' ? {
    get: session => { assert.equal(session, agents.get('agent-session').session); return '/worktree/current' },
    ensure: () => { throw new Error('Catalog reads must not repair or write directory state') },
  } : get(name)
  const view = await endpoint('list', { sessionId: 'agent-session' })
  assert.equal(agents.get('agent-session').session.header.cwd, '/work/agent')
  assert.equal(seen.snapshots[0].cwd, '/worktree/current')
  await endpoint('read', { sessionId: 'agent-session', id: view.items.find(row => row.owner === 'skill').id })
  assert.equal(seen.gets[0][1].cwd, '/worktree/current')
})

test('pack inheritance stays distinct from the directly editable child assignment', async () => {
  const { endpoint, bot, definitions } = fixture()
  definitions.push({ name: 'suite', kind: 'pack', description: 'Suite', items: ['echo', 'shared'] })
  bot.capabilities = ['suite']
  bot.packs = []
  let view = await endpoint('list', { sessionId: 'bot-session' })
  let row = view.items.find(item => item.id === 'capability:echo')
  assert.equal(row.mode, 'always')
  assert.equal(row.directMode, 'off')
  assert.deepEqual(row.inheritedFrom, ['suite'])
  bot.packs = ['echo']
  view = await endpoint('list', { sessionId: 'bot-session' })
  row = view.items.find(item => item.id === 'capability:echo')
  assert.equal(row.mode, 'always')
  assert.equal(row.directMode, 'catalog')
  assert.deepEqual(row.inheritedFrom, ['suite'])
})

test('installer records retain their owner and complete resource preview without duplicating provider rows', async () => {
  const { rt, endpoint, catalog, agents } = fixture()
  const reads = []
  const installed = { id: 'installed:fixture', sourceId: 'installed:fixture', kind: 'skill', name: 'imported', owner: 'installed', origin: 'user', source: 'https://github.com/example/skills', status: 'discovered', removable: true }
  rt.capabilityInstaller = {
    rows: async () => [installed],
    read: async (...args) => { reads.push(args); return { ...installed, content: 'Full skill content' } },
  }
  catalog.skills.push(skill('imported', 'runtime', 'ds-bot-installed-skills'))
  const signal = new AbortController().signal
  let view = await endpoint('list', { sessionId: 'agent-session' }, signal)
  assert.equal(view.items.filter(row => row.name === 'imported').length, 1)
  assert.equal(view.items.find(row => row.id === installed.id).owner, 'installed')
  const detail = await endpoint('read', { sessionId: 'agent-session', id: installed.id }, signal)
  assert.equal(detail.content, 'Full skill content')
  assert.deepEqual(reads[0], [installed.id, 'agent-session', signal])
  installed.kind = 'mcp'
  installed.status = 'connected'
  installed.tools = ['mcp__mi-fixture__read']
  view = await endpoint('list', { sessionId: 'agent-session' })
  assert.equal(view.items.find(row => row.id === installed.id).status, 'unknown')
  agents.get('agent-session').visibleTools = [{ name: 'mcp__mi-fixture__read' }]
  view = await endpoint('list', { sessionId: 'agent-session' })
  assert.equal(view.items.find(row => row.id === installed.id).status, 'ready')
})

test('desktop group availability uses only existing live member scopes and never allocates or resumes sessions', async () => {
  const { rt, endpoint, seen, agents, bot } = fixture({ desktop: true })
  const cold = { id: 'cold', name: 'Cold', capabilities: [] }
  const unallocated = { id: 'new', name: 'New', capabilities: [] }
  const room = { id: 'room', name: 'Editorial', members: [bot.id, cold.id, unallocated.id],
    sessions: { [bot.id]: 'member-session', [cold.id]: 'cold-session' } }
  const live = { ...agents.get('bot-session'), session: { id: 'member-session', header: { cwd: '/room/editorial' } },
    visibleTools: [{ name: 'mcp__echo__send' }, { name: 'skill' }] }
  rt.roomOf = id => id === room.id ? room : undefined
  rt.botOf = id => [bot, cold, unallocated].find(member => member.id === id)
  rt.groupOwners = new Map([['member-session', { roomId: room.id, botId: bot.id }], ['cold-session', { roomId: room.id, botId: cold.id }]])
  const liveReads = []
  rt.liveAgent = id => { liveReads.push(id); return id === live.session.id ? live : undefined }
  rt.ensureCapabilities = () => assert.fail('Group reads must not mount capabilities')
  rt.createSession = () => assert.fail('Group reads must not allocate an Agent')
  rt.capabilityInstaller = { rows: () => assert.fail('Installations do not target group member sessions') }
  const meta = { localUI: true }
  const target = { roomId: room.id, memberId: bot.id }
  const view = await endpoint('room-list', target, undefined, meta)
  assert.deepEqual(view.currentContext, { kind: 'group-member', roomId: room.id, botId: bot.id, label: 'Editorial · Writer' })
  assert.equal(view.groupStatus, 'observed')
  assert.equal(seen.snapshots[0].scope, live)
  assert.equal(seen.snapshots[0].cwd, '/room/editorial')
  assert.equal(view.items.find(row => row.id === 'capability:shared').status, 'unknown')
  assert.equal(view.items.find(row => row.id === 'capability:echo').status, 'ready')
  assert.ok(view.items.every(row => !row.editable && !row.removable))
  const detail = await endpoint('room-read', { ...target, id: 'capability:echo' }, undefined, meta)
  assert.deepEqual(detail.tools, ['mcp__echo__send'])
  assert.equal(detail.editable, false)
  const observed = await endpoint('room-list', { ...target, memberId: cold.id }, undefined, meta)
  const blank = await endpoint('room-list', { ...target, memberId: unallocated.id }, undefined, meta)
  for (const view of [observed, blank]) {
    assert.equal(view.groupStatus, 'cold')
    assert.ok(view.items.length > 0)
    assert.ok(view.items.every(row => row.status === 'unknown' && /not loaded/.test(row.reason)))
    assert.equal(view.items.some(row => row.origin === 'workspace'), false)
  }
  assert.equal(seen.snapshots.at(-1).scope, undefined)
  assert.equal(liveReads.includes(undefined), false)
  assert.deepEqual(seen.resolved, [])
  await assert.rejects(endpoint('list', { sessionId: live.session.id }, undefined, meta), { code: 'bot/not-found' })
  await assert.rejects(endpoint('room-list', { roomId: room.id, memberId: 'removed' }, undefined, meta), { code: 'bot/not-found' })
  await assert.rejects(endpoint('room-read', { ...target, sessionId: 'bot-session', id: 'capability:echo' }, undefined, meta), { code: 'bot/invalid' })
  for (const disallowed of [{}, { localUI: true, remote: true }, { localUI: true, viaPhone: true }, { localUI: true, model: true }]) {
    await assert.rejects(endpoint('room-list', target, undefined, disallowed), { code: 'bot/refused' })
  }
  const other = fixture({ desktop: false }).endpoint
  await assert.rejects(other('room-list', target, undefined, meta), { code: 'bot/refused' })
})

test('group availability rejects a member who leaves during live discovery', async () => {
  const { rt, endpoint, seen, agents, bot, skills, catalog } = fixture({ desktop: true })
  const live = { ...agents.get('bot-session'), session: { id: 'member-session', header: { cwd: '/room/editorial' } } }
  const room = { id: 'editorial', members: [bot.id], sessions: { [bot.id]: live.session.id } }
  rt.roomOf = () => room
  rt.groupOwners = new Map([[live.session.id, { roomId: room.id, botId: bot.id }]])
  rt.liveAgent = () => live
  skills.snapshot = async () => { room.members = []; return catalog }
  await assert.rejects(endpoint('room-list', { roomId: room.id, memberId: bot.id }, undefined, { localUI: true }), { code: 'bot/not-found' })
  assert.deepEqual(seen.resolved, [])
})
