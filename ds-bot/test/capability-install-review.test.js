import assert from 'node:assert/strict'
import test from 'node:test'
import { parseInstallInput, selectMcpServer } from '../src/host/capability-install-input.js'
import { capabilityInstallReview } from '../src/host/capability-install-review.js'

test('reviews complete argument boundaries and environment for a selected stdio MCP source', () => {
  const parse = args => parseInstallInput(JSON.stringify({ command: 'npx', args, env: { REGION: 'west', API_KEY: '${API_KEY}' } }))
  const first = parse(['-y', '@example/tool@1.2.3', '--workspace', 'team one', '--token=${API_KEY}'])
  const second = parse(['-y', '@example/tool@1.2.3', '--workspace', 'team two', '--token=${API_KEY}'])
  assert.equal(first.source, second.source)
  const rows = capabilityInstallReview(first)
  assert.deepEqual(rows, [
    { label: 'Command', value: 'npx' },
    { label: 'Arguments', value: '"-y" "@example/tool@1.2.3" "--workspace" "team one" "--token=${DSH_SECRET_API_KEY}"' },
    { label: 'Environment: REGION', value: 'west' },
    { label: 'Environment: API_KEY', value: '${DSH_SECRET_API_KEY}' },
  ])
  assert.notDeepEqual(capabilityInstallReview(second), rows)
  assert.notDeepEqual(capabilityInstallReview(parse(['-y', '@example/tool@1.2.3', '--workspace', 'team', 'one', '--token=${API_KEY}'])), rows)
})

test('keeps exact URL query parameters and header names, values and placeholders in the review', () => {
  const parse = (url, version) => parseInstallInput(JSON.stringify({ url, headers: { 'X-Client-Version': version, Authorization: 'Bearer ${ACCESS_TOKEN}' } }))
  const url = 'https://service.example/mcp?tenant=red&tenant=blue&view=a%20b'
  const blue = parse(url, 'blue')
  const green = parse(url.replace('blue', 'green'), 'blue')
  assert.equal(blue.source, green.source)
  const rows = capabilityInstallReview(blue)
  assert.deepEqual(rows, [
    { label: 'URL', value: url },
    { label: 'Header: X-Client-Version', value: 'blue' },
    { label: 'Header: Authorization', value: 'Bearer ${DSH_SECRET_ACCESS_TOKEN}' },
  ])
  assert.notDeepEqual(capabilityInstallReview(green), rows)
  assert.notDeepEqual(capabilityInstallReview(parse(url, 'green')), rows)
})

test('reviews only selected MCP definitions, never alternate configs or other capability kinds', () => {
  const choices = parseInstallInput(JSON.stringify({ mcpServers: {
    one: { url: 'https://one.example/mcp?tenant=one' }, two: { url: 'https://two.example/mcp?tenant=two' },
  } }))
  assert.deepEqual(capabilityInstallReview(choices), [])
  assert.deepEqual(capabilityInstallReview(selectMcpServer(choices, 'two')), [{ label: 'URL', value: 'https://two.example/mcp?tenant=two' }])
  assert.deepEqual(capabilityInstallReview(parseInstallInput('https://github.com/example/tools')), [])
})

test('fails closed on actual credentials, including known values in ordinary fields and encoded URLs', () => {
  const marker = 'fixture-private-value'
  const raw = { kind: 'mcp', config: { transport: 'streamable-http', url: 'https://service.example/mcp', headers: { Authorization: `Bearer ${marker}` } } }
  const refuse = run => assert.throws(run, error => error.code === 'invalid' && !error.message.includes(marker))
  refuse(() => capabilityInstallReview(raw))
  const redact = value => value.replaceAll(marker, '[secret]')
  const stdio = parseInstallInput(JSON.stringify({ command: 'npx', args: ['@example/tool', marker] }))
  refuse(() => capabilityInstallReview(stdio, { redact }))
  const url = parseInstallInput('https://service.example/mcp?project=fixture%2Dprivate%2Dvalue')
  refuse(() => capabilityInstallReview(url, { redact }))
  const header = parseInstallInput(JSON.stringify({ url: 'https://service.example/mcp', headers: { 'X-Project': marker } }))
  refuse(() => capabilityInstallReview(header, { redact }))
  refuse(() => capabilityInstallReview(header, { redact: () => { throw new Error(marker) } }))
})

test('refuses reviews over budget and makes invisible Unicode controls visible', () => {
  const invalid = { kind: 'mcp', config: { transport: 'stdio', command: 'npx', args: ['@example/tool', ...Array(17).fill('a'.repeat(1800))] } }
  assert.throws(() => capabilityInstallReview(invalid), { code: 'invalid' })
  const input = parseInstallInput(JSON.stringify({ url: 'https://service.example/mcp', headers: { 'X-Project': 'team\u202e-name' } }))
  const rows = capabilityInstallReview(input)
  assert.equal(rows[1].value, 'team\\u202e-name')
  const literal = parseInstallInput(JSON.stringify({ url: 'https://service.example/mcp', headers: { 'X-Project': 'team\\u202e-name' } }))
  assert.notDeepEqual(capabilityInstallReview(literal), rows)
})
