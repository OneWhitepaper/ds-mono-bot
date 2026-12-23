import assert from 'node:assert/strict'
import test from 'node:test'
import { browserNewPart, commandOnly, groupNewPart, isArchivedPart, newPartBody, newPartCommand } from './new-part.ts'

test('new part is a clean host operation on the current Bot chat', () => {
  assert.equal(newPartCommand(' /NEW-PART ', 'bot', 0, true), 'run')
  assert.equal(newPartCommand('/换到新的一段', 'bot', 0, true), 'run')
  assert.equal(newPartCommand('/new-partner', 'bot', 0, true), 'none')
  assert.equal(newPartCommand('/new-part', 'agent', 0, true), 'none')
  assert.deepEqual(newPartBody('bot-1', 'part-1'), { botId: 'bot-1', sessionId: 'part-1', manual: true, clean: true })
})

test('new part leaves draft content in place if a command cannot run', () => {
  assert.equal(newPartCommand('/new-part', 'bot', 1, true), commandOnly)
  assert.equal(newPartCommand('/new-part\nKeep this text', 'bot', 0, true), commandOnly)
  assert.equal(newPartCommand('/new-part', 'bot', 0, false), browserNewPart)
  assert.equal(newPartCommand('/new-part @Bot', 'room', 0, true), groupNewPart)
})

test('roster updates trigger a refresh only for a known archived part', () => {
  assert.equal(isArchivedPart('old', 'new', ['old']), true)
  assert.equal(isArchivedPart('new', 'old', ['older']), false)
  assert.equal(isArchivedPart('new', 'new', ['old']), false)
})
