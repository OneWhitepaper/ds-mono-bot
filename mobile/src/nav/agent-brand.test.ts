import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getLang, setLang, t } from '../ui/i18n.ts'
import { agentName } from '../ui/phrases.ts'

test('mobile agent labels rebrand legacy defaults and retain custom names', () => {
  assert.equal(agentName({}), 'MoMo agent')
  assert.equal(agentName({ name: '' }), 'MoMo agent')
  assert.equal(agentName({ name: 'DSH Agent' }), 'MoMo agent')
  assert.equal(agentName({ name: 'MoMo agent' }), 'MoMo agent')
  assert.equal(agentName({ name: 'Project Agent' }), 'Project Agent')
})

test('mobile agent actions and chat prompts use the same brand in English and Chinese', tctx => {
  const previous = getLang()
  tctx.after(() => setLang(previous))
  setLang('en')
  assert.equal(t('Add MoMo agent'), 'Add MoMo agent')
  assert.equal(t('Message {name}', { name: agentName({}) }), 'Message MoMo agent')
  setLang('zh')
  assert.equal(t('Add MoMo agent'), '添加 MoMo agent')
  assert.equal(t('Message {name}', { name: agentName({ name: 'DSH Agent' }) }), '给 MoMo agent 发消息')
})
