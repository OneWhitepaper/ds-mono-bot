import assert from 'node:assert/strict'
import { test } from 'node:test'
import McpManager from '@deepseek-ai/dsh-mcp-manager'
import { createMcpCenter } from '../src/host/capability-center-mcp.js'

const inherited = { transport: 'stdio', command: 'fixture-server', args: [], env: {}, enabled: true }
const copy = value => structuredClone(value)

function merge(base, patch) {
  const value = copy(base)
  for (const [key, next] of Object.entries(patch)) {
    value[key] = next !== null && typeof next === 'object' && !Array.isArray(next)
      ? merge(value[key] ?? {}, next) : copy(next)
  }
  return value
}

function harness(options = {}) {
  const base = { servers: copy(options.base ?? { inherited }) }
  const user = { servers: copy(options.user ?? {
    own: { transport: 'streamable-http', url: 'https://fixture.invalid/mcp', headers: {}, enabled: false },
  }) }
  let revision = options.revision ?? 7
  const writes = []
  const calls = { list: 0, probe: 0, restart: 0, describe: [] }
  const namespace = options.namespace ?? 'global-mcp-fleet'
  const settings = {
    writable: options.writable !== false,
    describe(opts) {
      calls.describe.push(opts)
      return [
        { ns: 'unrelated', value: { servers: { unrelated: { dangerous: true } } }, revision: 3 },
        {
          ns: namespace,
          schema: McpManager.Config.toJSON(),
          value: merge(base, user), base: copy(base), user: copy(user), revision,
          secrets: options.secrets ?? [],
        },
      ]
    },
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, namespace)
      if (options.conflict || expectedRevision !== revision) {
        throw Object.assign(new Error('fixture-private-conflict-detail'), { code: 'SETTINGS_CONFLICT' })
      }
      if (options.writeError) throw new Error(options.writeError)
      writes.push(copy(ops))
      for (const op of ops) {
        let target = user
        for (const key of op.path.slice(0, -1)) target = target[key] ??= {}
        if (op.op === 'set') target[op.path.at(-1)] = copy(op.value)
        else delete target[op.path.at(-1)]
      }
      revision++
    },
  }
  const manager = {
    config: { servers: { get: () => merge(base, user).servers } },
    list() {
      calls.list++
      if (options.listError) throw new Error('fixture-private-list-error')
      return [
        ...Object.entries(merge(base, user).servers).map(([name, value]) => ({
          name, configured: true, status: value.enabled === false ? { state: 'disabled' } : {
            state: 'connected', toolCount: 2, connectedAt: 1,
            lastError: 'fixture-private-status-detail',
          },
        })),
        { name: 'extension', configured: true, status: { state: 'connecting', attempt: 0 } },
        { name: 'removed', configured: false, status: { state: 'failed', reason: 'cleanup', result: {
          closeConfirmed: false, cleanupError: 'fixture-private-cleanup-detail',
        } } },
      ]
    },
    async probe(name, spec) {
      calls.probe++
      assert.equal(name, 'own')
      assert.ok(spec.signal instanceof AbortSignal)
      if (options.probe) return options.probe(name, spec)
      return { ok: true, toolNames: ['echo', 'inspect'], truncated: false, durationMs: 12, closeConfirmed: true }
    },
    async restart(name) {
      calls.restart++
      assert.equal(name, 'own')
      if (options.restartError) throw new Error(options.restartError)
    },
  }
  const services = { mcpManager: manager, settings, configEditor: { entries: () => [
    { options: { id: 'unrelated', name: 'fixture-unrelated' } },
    { options: { id: namespace, name: '@deepseek-ai/dsh-mcp-manager' } },
  ] } }
  for (const key of options.missing ?? []) delete services[key]
  const rt = { ctx: { get: name => services[name] }, readOnly: () => options.readOnly, redactSecrets: options.redactSecrets }
  return { center: createMcpCenter(rt), calls, writes, user, base, settings, services }
}

test('native MCP list stays passive and distinguishes user, inherited, plugin and retired entries', async () => {
  const { center, calls } = harness()
  const list = await center.list()
  assert.equal(list.nativeMcpAvailable, true)
  assert.equal(list.namespace, 'global-mcp-fleet')
  assert.equal(list.revision, 7)
  assert.deepEqual(list.items.map(({ id, origin, status, editable, removable }) => ({ id, origin, status, editable, removable })), [
    { id: 'native-mcp:inherited', origin: 'builtin', status: 'connected', editable: true, removable: false },
    { id: 'native-mcp:own', origin: 'user', status: 'disabled', editable: true, removable: true },
    { id: 'native-mcp:extension', origin: 'plugin', status: 'connecting', editable: false, removable: false },
    { id: 'native-mcp:removed', origin: 'builtin', status: 'failed', editable: false, removable: false },
  ])
  assert.equal(calls.probe, 0)
  assert.equal(calls.restart, 0)
  assert.ok(calls.describe.every(options => options.redactSecrets === true))
  assert.doesNotMatch(JSON.stringify(list), /fixture-private/)
  assert.ok(list.items.every(row => row.owner === 'native-mcp' && row.kind === 'mcp'))
})

test('native MCP unavailable manager degrades without disabling the center', async () => {
  const { center } = harness({ missing: ['mcpManager'] })
  const result = await center.list()
  assert.equal(result.nativeMcpAvailable, false)
  assert.deepEqual(result.items, [])
  assert.ok(result.warnings.length)
  await assert.rejects(center.endpoint('probe', { id: 'native-mcp:own' }), { code: 'bot/refused' })
})

test('native details redact inline transport credentials while retaining credential references', async () => {
  const { center } = harness({ user: { own: {
    transport: 'streamable-http',
    url: 'https://fixture-user:fixture-password@fixture.invalid/mcp?token=fixture-query',
    headers: { Authorization: 'Bearer fixture-inline-header', Referenced: 'Bearer ${credential:SAFE_REF}' },
    env: { API_KEY: 'fixture-inline-env', REFERENCED: '${credential:ENV_REF}' },
    args: ['--token', 'fixture-inline-argument'], enabled: true,
  } } })
  const row = await center.read('native-mcp:own')
  const serialized = JSON.stringify(row)
  assert.doesNotMatch(serialized, /fixture-(?:user|password|query|inline)/)
  assert.match(serialized, /\$\{credential:SAFE_REF\}/)
  assert.match(serialized, /\$\{credential:ENV_REF\}/)
  assert.equal(row.config.headers.Authorization, '[redacted]')
  assert.equal(row.config.env.API_KEY, '[redacted]')
  assert.equal(row.tools, undefined)
})

test('native edit preserves masked and hidden values and unrelated servers through path mutations', async () => {
  const config = {
    transport: 'stdio', command: 'fixture-server', args: ['--token', 'fixture-inline-argument'],
    env: { API_KEY: 'fixture-inline-env', REFERENCED: '${credential:ENV_REF}' },
    startupTimeoutMs: 30000, enabled: false,
  }
  const { center, user, base, writes } = harness({ user: { own: config }, secrets: [
    { path: ['servers', 'own', 'oauth', 'clientSecret'], set: true },
  ] })
  const details = await center.read('native-mcp:own')
  const result = await center.endpoint('save', { id: details.id, config: {
    ...details.config, startupTimeoutMs: 40000,
  }, expectedRevision: details.revision })
  assert.equal(result.revision, 8)
  assert.deepEqual(user.servers.own, { ...config, startupTimeoutMs: 40000 })
  assert.deepEqual(base.servers, { inherited })
  assert.ok(writes[0].every(op => op.path[0] === 'servers' && op.path[1] === 'own'))
  assert.ok(writes[0].every(op => op.path.length > 2))
})

test('native save resolves the manager namespace and adds one entry without replacing siblings', async () => {
  const { center, user, base } = harness({ namespace: 'my-renamed-manager' })
  const result = await center.endpoint('save', { name: 'new_server', expectedRevision: 7,
    config: { transport: 'stdio', command: 'fixture-server', args: [], env: {} },
  })
  assert.equal(result.id, 'native-mcp:new_server')
  assert.equal(result.namespace, 'my-renamed-manager')
  assert.equal(user.servers.new_server.command, 'fixture-server')
  assert.ok(user.servers.own)
  assert.deepEqual(base.servers, { inherited })
})

test('native writes reject missing and stale revisions without leaking provider errors', async () => {
  const { center, writes } = harness({ conflict: true })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: true }), { code: 'bot/invalid' })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 6 }), { code: 'bot/stale' })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 7 }), error => {
    assert.equal(error.code, 'bot/stale')
    assert.doesNotMatch(error.message, /fixture-private/)
    return true
  })
  assert.deepEqual(writes, [])
})

test('native toggle changes inherited intent but deletion cannot remove inherited or plugin ownership', async () => {
  const { center, user, writes } = harness()
  await center.endpoint('toggle', { id: 'native-mcp:inherited', enabled: false, expectedRevision: 7 })
  assert.deepEqual(user.servers.inherited, { enabled: false })
  await assert.rejects(center.endpoint('delete', { id: 'native-mcp:inherited', expectedRevision: 8 }), { code: 'bot/refused' })
  await assert.rejects(center.endpoint('save', { id: 'native-mcp:extension', config: inherited, expectedRevision: 8 }), { code: 'bot/refused' })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:extension', enabled: false, expectedRevision: 8 }), { code: 'bot/refused' })
  assert.equal(writes.length, 1)
})

test('native delete only removes a user-layer entry', async () => {
  const { center, user, base } = harness()
  assert.deepEqual(await center.endpoint('delete', { id: 'native-mcp:own', expectedRevision: 7 }), { ok: true, id: 'native-mcp:own' })
  assert.equal(user.servers.own, undefined)
  assert.deepEqual(base.servers, { inherited })
  await assert.rejects(center.read('native-mcp:own'), { code: 'bot/not-found' })
})

test('native diagnostics explicitly call the existing manager and expose tools only after a probe', async () => {
  const { center, calls } = harness()
  assert.equal((await center.read('native-mcp:own')).tools, undefined)
  const result = await center.endpoint('probe', { id: 'native-mcp:own' })
  assert.deepEqual(result.probe.toolNames, ['echo', 'inspect'])
  assert.deepEqual(result.tools, [{ name: 'echo' }, { name: 'inspect' }])
  assert.deepEqual((await center.read('native-mcp:own')).tools, result.tools)
  await center.endpoint('restart', { id: 'native-mcp:own' })
  assert.equal(calls.probe, 1)
  assert.equal(calls.restart, 1)
  assert.equal((await center.read('native-mcp:own')).tools, undefined)
})

test('native probe cache expires when configuration revision changes', async () => {
  const { center } = harness()
  await center.endpoint('probe', { id: 'native-mcp:own' })
  await center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 7 })
  assert.equal((await center.read('native-mcp:own')).tools, undefined)
})

test('native concurrent probes do not open duplicate connections', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const { center, calls } = harness({ probe: async () => {
    await held
    return { ok: true, toolNames: [], closeConfirmed: true, durationMs: 1, truncated: false }
  } })
  const first = center.endpoint('probe', { id: 'native-mcp:own' })
  const second = center.endpoint('probe', { id: 'native-mcp:own' })
  await new Promise(resolve => setImmediate(resolve))
  release()
  await Promise.all([first, second])
  assert.equal(calls.probe, 1)
})

test('native diagnostics redact upstream failures and tool names containing configured secrets', async () => {
  const { center } = harness({ user: { own: {
    transport: 'stdio', command: 'fixture-server', env: { TOKEN: 'fixture-inline-env' }, enabled: false,
  } }, probe: async () => ({ ok: true,
    toolNames: ['echo', 'inspect_fixture-inline-env'], serverInfo: { name: 'fixture-inline-env', version: 'fixture-inline-env' },
    truncated: false, durationMs: 1, closeConfirmed: false, cleanupError: 'fixture-inline-env',
  }) })
  const result = await center.endpoint('probe', { id: 'native-mcp:own' })
  assert.doesNotMatch(JSON.stringify(result), /fixture-inline-env/)
  assert.equal(result.probe.closeConfirmed, false)
  const failed = harness({ probe: async () => { throw new Error('fixture-private-probe-error') } })
  await assert.rejects(failed.center.endpoint('probe', { id: 'native-mcp:own' }), error => {
    assert.equal(error.code, 'bot/refused')
    assert.doesNotMatch(error.message, /fixture-private/)
    return true
  })
})

test('native read-only mode refuses all writes and active diagnostics', async () => {
  const { center, calls, writes } = harness({ readOnly: 'fixture-private-read-only' })
  assert.ok((await center.list()).items.every(row => !row.editable && !row.removable))
  for (const action of ['save', 'toggle', 'delete', 'probe', 'restart']) {
    await assert.rejects(center.endpoint(action, { id: 'native-mcp:own', enabled: true, config: inherited, expectedRevision: 7 }), error => {
      assert.equal(error.code, 'bot/read-only')
      assert.doesNotMatch(error.message, /fixture-private/)
      return true
    })
  }
  assert.equal(calls.probe, 0)
  assert.equal(calls.restart, 0)
  assert.deepEqual(writes, [])
})

test('native missing settings keeps diagnostics available and protects configuration', async () => {
  const { center } = harness({ missing: ['settings'] })
  assert.ok((await center.list()).items.every(row => !row.editable))
  await assert.rejects(center.endpoint('save', { name: 'new', config: inherited, expectedRevision: 7 }), { code: 'bot/refused' })
  assert.equal((await center.endpoint('probe', { id: 'native-mcp:own' })).probe.ok, true)
})

test('native invalid ids, prototypes and oversized configs never reach providers', async () => {
  const { center, calls, writes } = harness()
  for (const id of ['own', 'native-mcp:__proto__', 'native-mcp:../escape', 'native-mcp:' + 'x'.repeat(33)]) {
    await assert.rejects(center.read(id), { code: 'bot/invalid' })
  }
  for (const body of [
    { name: '__proto__', config: inherited, expectedRevision: 7 },
    { name: 'new', config: JSON.parse('{"transport":"stdio","command":"fixture-server","env":{"__proto__":"pollute"}}'), expectedRevision: 7 },
    { name: 'new', config: { transport: 'stdio', command: 'x'.repeat(65537) }, expectedRevision: 7 },
    { name: 'new', config: { transport: 'stdio', command: 'fixture-server', args: Array(257).fill('x') }, expectedRevision: 7 },
    { id: 'native-mcp:own', name: 'renamed', config: inherited, expectedRevision: 7 },
  ]) await assert.rejects(center.endpoint('save', body), { code: 'bot/invalid' })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: 'yes', expectedRevision: 7 }), { code: 'bot/invalid' })
  await assert.rejects(center.endpoint('unknown', { id: 'native-mcp:own' }), { code: 'bot/invalid' })
  assert.deepEqual(writes, [])
  assert.equal(calls.probe, 0)
})

test('native failed provider messages cannot cross the adapter boundary', async () => {
  const { center } = harness({ writeError: 'fixture-private-write-detail' })
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 7 }), error => {
    assert.equal(error.code, 'bot/refused')
    assert.doesNotMatch(error.message, /fixture-private/)
    return true
  })
  const broken = harness({ listError: true })
  const listed = await broken.center.list()
  assert.equal(listed.nativeMcpAvailable, true)
  assert.ok(listed.warnings.length)
  assert.doesNotMatch(JSON.stringify(listed), /fixture-private/)
})

test('native missing or disposed Cordis service getters degrade safely', async () => {
  const ctx = { get: () => undefined }
  for (const name of ['mcpManager', 'settings', 'configEditor']) {
    Object.defineProperty(ctx, name, { get() { throw new Error('fixture-private-disposed-service') } })
  }
  const center = createMcpCenter({ ctx, readOnly: () => undefined })
  const result = await center.list()
  assert.equal(result.nativeMcpAvailable, false)
  assert.deepEqual(result.items, [])
  assert.doesNotMatch(JSON.stringify(result), /fixture-private/)
})

test('native provider discovery failures report an incomplete catalog', async () => {
  const broken = harness({ listError: true })
  assert.equal((await broken.center.list()).complete, false)
  const unavailable = harness({ missing: ['mcpManager'] })
  assert.notEqual((await unavailable.center.list()).complete, false)
})

test('native URL credential references survive masking of inline user information', async () => {
  const { center } = harness({ user: { own: {
    transport: 'streamable-http', url: 'https://${credential:USER}:${credential:PASSWORD}@fixture.invalid/mcp?key=${credential:QUERY}',
  } } })
  const details = await center.read('native-mcp:own')
  assert.match(details.config.url, /\$\{credential:USER\}/)
  assert.match(details.config.url, /\$\{credential:PASSWORD\}/)
  assert.match(details.config.url, /\$\{credential:QUERY\}/)
})

test('native synchronous diagnostic failures do not poison later retries', async () => {
  const { center, services } = harness()
  services.mcpManager.probe = () => { throw new Error('fixture-private-synchronous-probe') }
  await assert.rejects(center.endpoint('probe', { id: 'native-mcp:own' }), { code: 'bot/refused' })
  services.mcpManager.probe = () => ({ ok: true, toolNames: ['retried'], closeConfirmed: true })
  const retry = await center.endpoint('probe', { id: 'native-mcp:own' })
  assert.equal(retry.probe.ok, true)
  assert.deepEqual(retry.probe.toolNames, ['retried'])
})

test('native settings ownership is discovered by public schema when entry metadata is unavailable', async () => {
  const { center } = harness({ missing: ['configEditor'], namespace: 'chosen-by-profile' })
  assert.equal((await center.read('native-mcp:own')).namespace, 'chosen-by-profile')
  const ambiguous = harness({ missing: ['configEditor'] })
  const describe = ambiguous.settings.describe
  ambiguous.settings.describe = options => {
    const rows = describe(options)
    return [...rows, { ...rows[1], ns: 'another-manager' }]
  }
  assert.ok((await ambiguous.center.list()).items.every(row => !row.editable))
  await assert.rejects(ambiguous.center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 7 }), { code: 'bot/refused' })
})

test('native cancellation never starts diagnostics and never returns the caller abort reason', async () => {
  const { center, calls } = harness()
  const controller = new AbortController()
  controller.abort(new Error('fixture-private-abort-reason'))
  await assert.rejects(center.endpoint('probe', { id: 'native-mcp:own' }, controller.signal), error => {
    assert.equal(error.code, 'bot/cancelled')
    assert.doesNotMatch(error.message, /fixture-private/)
    return true
  })
  assert.equal(calls.probe, 0)
})

test('native edits do not erase a schema-secret field absent from the settings response', async () => {
  const { center, user, settings } = harness({ user: { own: {
    transport: 'stdio', command: 'fixture-server', args: [],
    env: { HIDDEN: 'fixture-hidden-value', VISIBLE: '${credential:VISIBLE_REF}' }, enabled: false,
  } }, secrets: [{ path: ['servers', 'own', 'env', 'HIDDEN'], set: true }] })
  const describe = settings.describe
  settings.describe = options => describe(options).map(row => {
    if (row.value?.servers?.own?.env) {
      delete row.value.servers.own.env.HIDDEN
      delete row.user.servers.own.env.HIDDEN
    }
    return row
  })
  const details = await center.read('native-mcp:own')
  assert.equal(details.config.env.HIDDEN, undefined)
  await center.endpoint('save', { id: details.id, expectedRevision: details.revision,
    config: { ...details.config, command: 'updated-server', env: { ...details.config.env, NEW: '${credential:NEW_REF}' } },
  })
  assert.equal(user.servers.own.env.HIDDEN, 'fixture-hidden-value')
  assert.equal(user.servers.own.env.NEW, '${credential:NEW_REF}')
  assert.equal(user.servers.own.command, 'updated-server')
})

test('native saved secrets in unusual configuration positions are masked and preserved on edits', async () => {
  const url = 'https://fixture.invalid/path_fixture-known-value/end'
  const clientId = 'client_fixture-known-value'
  const { center, user } = harness({ user: { own: {
    transport: 'streamable-http', url,
    oauth: { credentialKey: 'mcp-client/fixture', clientId }, enabled: false,
  } }, redactSecrets: text => text.replaceAll('fixture-known-value', '[secret:FIXTURE]') })
  const details = await center.read('native-mcp:own')
  assert.equal(details.config.url, '[redacted]')
  assert.equal(details.config.oauth.clientId, '[redacted]')
  assert.doesNotMatch(JSON.stringify(details), /fixture-known-value|\[secret:FIXTURE\]/)
  await center.endpoint('save', { id: details.id, config: { ...details.config, enabled: true }, expectedRevision: details.revision })
  assert.equal(user.servers.own.url, url)
  assert.equal(user.servers.own.oauth.clientId, clientId)
  assert.equal(user.servers.own.enabled, true)
})

test('native diagnostic and cached tool names pass through the runtime saved-secret redactor', async () => {
  const { center } = harness({
    redactSecrets: text => text.replaceAll('fixture-known-value', '[secret:FIXTURE]'),
    probe: async () => ({ ok: true, toolNames: ['echo', 'tool_fixture-known-value'], truncated: false, closeConfirmed: true }),
  })
  const details = await center.endpoint('probe', { id: 'native-mcp:own' })
  assert.deepEqual(details.probe.toolNames, ['echo', '[redacted]'])
  assert.deepEqual(details.tools, [{ name: 'echo' }, { name: '[redacted]' }])
  assert.doesNotMatch(JSON.stringify(await center.read('native-mcp:own')), /fixture-known-value|\[secret:FIXTURE\]/)
})

test('native runtime redaction preserves valid credential reference names', async () => {
  const { center } = harness({ user: { own: {
    transport: 'stdio', command: 'fixture-server', env: { TOKEN: '${credential:VISIBLE_REF}' },
  } }, redactSecrets: text => text.replaceAll('VISIBLE_REF', '[secret:FIXTURE]') })
  assert.equal((await center.read('native-mcp:own')).config.env.TOKEN, '${credential:VISIBLE_REF}')
})

test('native cached tools are redacted again when a saved secret becomes known after the probe', async () => {
  let known = false
  const { center } = harness({
    redactSecrets: text => known ? text.replaceAll('fixture-known-value', '[secret:FIXTURE]') : text,
    probe: async () => ({ ok: true, toolNames: ['tool_fixture-known-value'], closeConfirmed: true }),
  })
  await center.endpoint('probe', { id: 'native-mcp:own' })
  known = true
  assert.deepEqual((await center.read('native-mcp:own')).tools, [{ name: '[redacted]' }])
})

test('native known-secret server identities are omitted and cannot be operated through hidden ids', async () => {
  const name = 'private_fixture-known-value'
  const { center, writes, calls } = harness({ user: { own: inherited, [name]: inherited },
    redactSecrets: text => text.replaceAll('fixture-known-value', '[secret:FIXTURE]'),
  })
  const listed = await center.list()
  assert.equal(listed.complete, false)
  assert.ok(listed.warnings.length)
  assert.ok(listed.items.some(row => row.id === 'native-mcp:own'))
  assert.doesNotMatch(JSON.stringify(listed), /fixture-known-value|\[secret:FIXTURE\]/)
  const id = 'native-mcp:' + name
  await assert.rejects(center.read(id), { code: 'bot/not-found' })
  for (const action of ['save', 'toggle', 'delete', 'probe', 'restart']) {
    await assert.rejects(center.endpoint(action, { id, config: inherited, enabled: true, expectedRevision: 7 }), failure => {
      assert.equal(failure.code, 'bot/not-found')
      assert.doesNotMatch(failure.message, /fixture-known-value/)
      return true
    })
  }
  assert.deepEqual(writes, [])
  assert.equal(calls.probe, 0)
  assert.equal(calls.restart, 0)
})

test('native known-secret namespace identities stay out of public descriptors and disable configuration writes', async () => {
  const { center, writes } = harness({ namespace: 'namespace_fixture-known-value',
    redactSecrets: text => text.replaceAll('fixture-known-value', '[secret:FIXTURE]'),
  })
  const listed = await center.list()
  assert.equal(listed.complete, false)
  assert.equal(listed.namespace, undefined)
  assert.ok(listed.items.every(row => !row.editable && !row.removable))
  assert.doesNotMatch(JSON.stringify(listed), /fixture-known-value|\[secret:FIXTURE\]/)
  const details = await center.read('native-mcp:own')
  assert.equal(details.namespace, undefined)
  assert.doesNotMatch(JSON.stringify(details), /fixture-known-value|\[secret:FIXTURE\]/)
  await assert.rejects(center.endpoint('toggle', { id: 'native-mcp:own', enabled: true, expectedRevision: 7 }), { code: 'bot/refused' })
  assert.deepEqual(writes, [])
})
