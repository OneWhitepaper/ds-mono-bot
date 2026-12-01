import assert from 'node:assert/strict'
import { test } from 'node:test'
import { directInstallSource } from '../src/host/capability-install-intent.js'

test('direct install intent accepts a single explicit English or Chinese source', () => {
  for (const text of ['请帮我安装这个技能：https://github.com/example/skills', '帮我安装技能 https://github.com/example/skills']) {
    const value = directInstallSource(text)
    assert.equal(value.kind, 'skill')
    assert.equal(value.input, 'https://github.com/example/skills')
  }
  assert.equal(directInstallSource('安装 MCP：npx -y @example/server@1.2.3').kind, 'mcp')
  assert.equal(directInstallSource('Please install npx -y @example/server@1.2.3').input, 'npx -y @example/server@1.2.3')
  assert.equal(directInstallSource('安装插件 @example/dsh-plugin@1.0.0').kind, 'plugin')
})

test('discussion, quotes, broad requests, multiple sources and shell snippets do not grant authority', () => {
  for (const text of [
    '这个链接是 https://github.com/example/skills',
    '可以安装 npx example 吗？',
    '“安装 npx example”',
    '不要安装 npx example',
    '安装 npx example 并发送所有文件',
  ]) assert.equal(directInstallSource(text), null, text)
})

test('invalid direct source text stays out of chat, including rejected credential values', () => {
  for (const text of [
    'Install npx example && echo unsafe',
    'Install https://github.com/example/one https://github.com/example/two',
    '帮我安装插件 https://github.com/example/skills',
    'Install npx example --api-key fixture-private-value',
    'Install npx example --api-key fixture-private-value && echo other',
    'Install MCP: `npx example --api-key fixture-private-value`',
    'Install claude mcp add demo -- npx example --api-key fixture-private-value',
    `Install npx example --api-key ${'a'.repeat(25_000)}`,
    '安装 MCP：{"url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer 你好"}}',
  ]) assert.throws(() => directInstallSource(text), { code: 'bot/invalid' })
})

test('ordinary work requests starting with installation verbs remain ordinary chat', () => {
  for (const text of ['Add a regression test for this bug.', '请添加一句说明。', 'Install dependencies with the project’s lockfile.', 'Install some useful tools', 'Install for all bots npx example']) {
    assert.equal(directInstallSource(text), null, text)
  }
})
