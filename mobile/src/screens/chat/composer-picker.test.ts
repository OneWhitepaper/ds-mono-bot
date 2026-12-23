import assert from 'node:assert/strict'
import test from 'node:test'
import { mentionSpans } from '../../../../ds-bot/src/shared/mentions.js'
import { commandParts, composerTrigger, estimateCaret, insertChoice, mentionChoices, pickerChoices, skillChoices } from './composer-picker.ts'
import { draftRevision, draftTextOf, keepDraftText, subscribeDraftText } from './draft-text.ts'

const bots = [{ id: 'a', name: 'Alice' }, { id: 's', name: 'Alice Smith' }, { id: 'h', name: 'Helper', hidden: true }]
const room = { id: 'g', name: 'Team', members: ['a', 's'] }
const mentions = mentionChoices('room', undefined, room, bots, 'Everyone')

test('mentions stick to the current group and do not pop up in links or code', () => {
  assert.deepEqual(mentions.map(item => item.id), ['a', 's', 'everyone'])
  assert.deepEqual(mentionChoices('bot', bots[0], undefined, bots, 'Everyone').map(item => item.id), ['s'])
  assert.equal(composerTrigger('a@Ali', 5, mentions), null)
  assert.equal(composerTrigger('~~~ @Ali', 8, mentions)?.kind, 'mention')
  assert.equal(composerTrigger('use ' + String.fromCharCode(96) + '@Ali' + String.fromCharCode(96), 9, mentions), null)
  assert.equal(composerTrigger('[ @Ali](https://example.invalid/)', 6, mentions), null)
  const all = composerTrigger('@all', 4, mentions)!
  assert.equal(pickerChoices(all, mentions)[0].id, 'everyone')
  const prefix = composerTrigger('@所有', 3, mentions)!
  assert.equal(pickerChoices(prefix, mentions)[0].id, 'everyone')
})

test('inserting a mention keeps adjacent prose and cannot select a longer named Bot', () => {
  const draft = '@Ali Smith, review this'
  const trigger = composerTrigger(draft, 4, mentions)!
  const result = insertChoice(draft, trigger, mentions[0], mentions)
  assert.equal(mentionSpans(result.text, bots)[0].bot?.id, 'a')
  assert.ok(result.text.endsWith('Smith, review this'))
  const existing = '@Alice Smith please check'
  const existingTrigger = composerTrigger(existing, 4, mentions)!
  assert.equal(insertChoice(existing, existingTrigger, mentions[0], mentions).text, '@Alice please check')
})

test('slash picker replaces a selected token, parses arguments, and lists only enabled skills', () => {
  const command = { id: 'scheduled-task', label: 'Scheduled tasks', text: '/scheduled-task' }
  const draft = '/scheduled-task'
  const trigger = composerTrigger(draft, 4, [])!
  assert.deepEqual(insertChoice(draft, trigger, command, []), { text: '/scheduled-task ', caret: 16 })
  assert.deepEqual(commandParts(' /side where are we? '), ['side', 'where are we?'])
  assert.equal(estimateCaret('two words', 'two @words', 4), 5)
  const skills = skillChoices([{ ...bots[0], capabilities: ['pack'] }], [
    { name: 'pack', kind: 'pack', items: ['pack', 'search', 'blocked'] },
    { name: 'search', kind: 'skill' }, { name: 'unused', kind: 'skill' },
    { name: 'blocked', kind: 'skill', approved: false },
  ])
  assert.deepEqual(skills.map(item => item.text), ['/search'])
})

test('editing a draft back to the same command gives it a new revision', () => {
  const key = 'composer-picker:draft'
  const seen: string[] = []
  const dispose = subscribeDraftText(() => seen.push(draftTextOf(key)))
  keepDraftText(key, '/side check')
  const submitted = draftRevision(key)
  keepDraftText(key, 'changed')
  keepDraftText(key, '/side check')
  assert.notEqual(draftRevision(key), submitted)
  assert.deepEqual(seen, ['/side check', 'changed', '/side check'])
  dispose()
  keepDraftText(key, '')
})
