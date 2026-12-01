import assert from 'node:assert/strict'
import test from 'node:test'
import { installInputFingerprint, parseInstallInput, selectMcpServer } from '../src/host/capability-install-input.js'

test('parses a GitHub skill location and keeps its ref and relative directory', () => {
  const url = 'https://github.com/example/tools/tree/release%2Fv2/skills/demo'
  const result = parseInstallInput(`Please install the skill from ${url}`)
  assert.equal(result.kind, 'skill')
  assert.equal(result.source, url)
  assert.equal(result.repository, 'https://github.com/example/tools')
  assert.equal(result.ref, 'release/v2')
  assert.equal(result.path, 'skills/demo')
  assert.equal(parseInstallInput('npx -y skills add https://github.com/example/tools').kind, 'skill')
  assert.throws(() => parseInstallInput('https://github.com/example/tools/tree/main/%2e%2e/skills'), /path/i)
})

test('keeps an exact compatible plugin package spec', () => {
  assert.equal(parseInstallInput('dsh plugins install @example/dsh-sample@1.2.3-beta.2').spec, '@example/dsh-sample@1.2.3-beta.2')
  assert.equal(parseInstallInput('dsh plugin add @example/sample@1.2.3').spec, '@example/sample@1.2.3')
  assert.equal(parseInstallInput('dsh-sample@next').kind, 'plugin')
  const git = `github:example/dsh-sample#${'a'.repeat(40)}`
  assert.equal(parseInstallInput(`dsh plugin add ${git}`).spec, git)
  assert.throws(() => parseInstallInput('dsh plugin add github:example/dsh-sample#main'), /package spec/i)
  assert.throws(() => parseInstallInput('dsh plugin install https://example.test/a.tgz'), /package spec/i)
  assert.throws(() => parseInstallInput('dsh plugin install @example/sample@^1.0.0'), /package spec/i)
})

test('parses quoted npm runner arguments without shell execution', () => {
  assert.deepEqual(parseInstallInput('npx -y @example/tool@1.2.3 --label "two words"').config, {
    transport: 'stdio', command: 'npx', args: ['-y', '@example/tool@1.2.3', '--label', 'two words'],
  })
  assert.deepEqual(parseInstallInput('pnpm dlx @example/tool --label \'two words\'').config.args,
    ['dlx', '@example/tool', '--label', 'two words'])
  assert.equal(parseInstallInput('npm exec --yes -- @example/tool').config.command, 'npm')
  assert.throws(() => parseInstallInput('codex mcp add demo -- npx -y @example/tool'), /MCP configuration commands/i)
  assert.throws(() => parseInstallInput('claude mcp add demo npx @example/tool'), /MCP configuration commands/i)
  assert.throws(() => parseInstallInput('npx --package @example/tool sh'), /runner arguments/i)
})

test('rejects compound commands and shell expansion', () => {
  for (const input of [
    'npx @example/tool && echo nope', 'pnpm dlx @example/tool | cat',
    'npx @example/tool "$(ignored)"', 'npx @example/tool `ignored`', 'npx @example/tool $PATH',
    'npx @example/tool\necho nope',
  ]) assert.throws(() => parseInstallInput(input), /shell/i)
  assert.throws(() => parseInstallInput(JSON.stringify({ command: 'npx', args: ['@example/tool', ';'] })), /shell/i)
})

test('validates every server in MCP JSON and requires explicit multi-server selection', () => {
  const input = JSON.stringify({ mcpServers: {
    one: { command: 'npx', args: ['-y', '@example/tool'], env: { API_KEY: '${EXAMPLE_KEY}' } },
    two: { type: 'http', url: 'https://service.example/mcp', headers: { Authorization: 'Bearer $DSH_SECRET_EXAMPLE_KEY' } },
  } })
  const result = parseInstallInput(input)
  assert.equal(result.config, undefined)
  assert.deepEqual(result.candidates.map(choice => [choice.path, choice.name]), [['one', 'one'], ['two', 'two']])
  const other = selectMcpServer(result, 'two')
  assert.equal(other.config.transport, 'streamable-http')
  assert.equal(other.config.headers.Authorization, 'Bearer ${DSH_SECRET_EXAMPLE_KEY}')
  assert.deepEqual(other.requirements, [{ name: 'EXAMPLE_KEY' }])
  assert.throws(() => selectMcpServer(result, 'three'), /select/i)
  assert.throws(() => parseInstallInput(JSON.stringify({ servers: {
    one: { url: 'https://service.example/mcp' }, two: { command: 'sh', args: [] },
  } })), /runner/i)
  assert.throws(() => parseInstallInput('{"url":"https://service.example/mcp","command":"npx"}'), /transport/i)
  assert.throws(() => parseInstallInput('{"mcpServers":{"one":{"url":"https://service.example/mcp","url":"https://other.example/mcp"}}}'), /duplicate/i)
  assert.equal(parseInstallInput('{"servers":{"demo":{"url":"https://service.example/mcp"}}}').name, 'demo')
})

test('collects requirement references and refuses literal credentials without echoing them', () => {
  const input = '{"command":"npx","args":["@example/tool","--token","${TOKEN}"],"env":{"API_KEY":"${DSH_SECRET_TOKEN}"}}'
  const parsed = parseInstallInput(input)
  assert.equal(parsed.config.env.API_KEY, '${DSH_SECRET_TOKEN}')
  assert.deepEqual(parsed.requirements, [{ name: 'TOKEN' }])
  assert.deepEqual(parseInstallInput('https://service.example/mcp?token=${TOKEN}').requirements, [{ name: 'TOKEN' }])
  const marker = 'test-value-not-a-real-secret'
  for (const text of [
    `npx @example/tool --url=https://user:${marker}@service.example/mcp`,
    `npx @example/tool --auth-header=${marker}`,
    `npx @example/tool --api-key "${marker}"`, `npx @example/tool --token=${marker}`,
    `https://user:${marker}@service.example/mcp`, `https://service.example/mcp?custom=Bearer+${marker}`,  `https://service.example/mcp?access_token=${marker}`,
    `https://service.example/mcp?token=%24%7B${marker}%7D`,
    JSON.stringify({ command: 'npx', args: ['@example/tool'], env: { API_KEY: marker } }),
    JSON.stringify({ url: 'https://service.example/mcp', headers: { Authorization: `Bearer ${marker}` } }),
    JSON.stringify({ url: 'https://service.example/mcp', headers: { 'X-Custom-Auth': `Bearer ${marker}` } }),
  ]) assert.throws(() => parseInstallInput(text), error => /credential/i.test(error.message) && !error.message.includes(marker))
  assert.throws(() => parseInstallInput('{"command":"npx","args":["@example/tool"],"env":{"NODE_OPTIONS":"${FLAGS}"}}'), /environment variable/i)
  assert.deepEqual(parseInstallInput('MCP: npx @example/tool --url=https://service.example/mcp?token=${TOKEN}').requirements, [{ name: 'TOKEN' }])
})


test('binds a source fingerprint to hidden configuration details instead of its display label', () => {
  const left = parseInstallInput('https://service.example/mcp?tenant=one')
  const right = parseInstallInput('https://service.example/mcp?tenant=two')
  assert.equal(left.source, right.source)
  assert.notEqual(installInputFingerprint(left), installInputFingerprint(right))
  const one = parseInstallInput('{"url":"https://service.example/mcp","headers":{"X-A":"a","X-B":"b"}}')
  const two = parseInstallInput('{"headers":{"X-B":"b","X-A":"a"},"url":"https://service.example/mcp"}')
  assert.equal(installInputFingerprint(one), installInputFingerprint(two))
})

test('preserves explicit GitHub SKILL.md intent in its canonical source and fingerprint', () => {
  const url = 'https://github.com/example/tools/blob/main/skills/demo/SKILL.md'
  const document = parseInstallInput(url)
  const directory = parseInstallInput('https://github.com/example/tools/tree/main/skills/demo')
  assert.equal(document.source, url)
  assert.equal(document.file, 'SKILL.md')
  assert.equal(document.path, directory.path)
  assert.notEqual(installInputFingerprint(document), installInputFingerprint(directory))
})

test('rejects credential literals in service key fields and plugin repository identifiers', () => {
  const marker = 'test-value-not-a-real-secret'
  for (const text of [
    JSON.stringify({ url: 'https://service.example/mcp', headers: { 'Ocp-Apim-Subscription-Key': marker } }),
    JSON.stringify({ url: 'https://service.example/mcp', headers: { 'X-Vendor-Key': marker } }),
    `https://service.example/mcp?subscriptionKey=${marker}`,
    `dsh plugin add github:example/sk-${marker}#${'a'.repeat(40)}`,
  ]) assert.throws(() => parseInstallInput(text), error => /credential/i.test(error.message) && !error.message.includes(marker))
  const config = parseInstallInput(JSON.stringify({ url: 'https://service.example/mcp',
    headers: { 'Ocp-Apim-Subscription-Key': '${AZURE_SUBSCRIPTION_KEY}' } }))
  assert.deepEqual(config.requirements, [{ name: 'AZURE_SUBSCRIPTION_KEY' }])
})

test('preserves literal apostrophes in direct URLs and quoted runner arguments', () => {
  const url = "https://service.example/mcp?q=hello'world'"
  const parsed = parseInstallInput(`Install MCP server from ${url}`)
  assert.equal(parsed.config.url, url)
  assert.notEqual(installInputFingerprint(parsed), installInputFingerprint(parseInstallInput('https://service.example/mcp?q=helloworld')))
  assert.equal(parseInstallInput('npx @example/tool --label "team\'s space"').config.args.at(-1), "team's space")
})
