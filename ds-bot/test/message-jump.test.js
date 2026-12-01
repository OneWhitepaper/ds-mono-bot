import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findMessageRow, jumpToMountedMessage, messageJumpTarget } from '../src/client/message-jump.js'

test('a historical inbox message retains its source anchor while the current conversation is mounted', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let centered = false
  let highlighted = false
  const row = {
    getAttribute: name => ({ 'data-bt-message-session': 'old-part', 'data-bt-message-id': 'event:12', 'data-bt-message-role': 'response' })[name],
    scrollIntoView: () => { centered = true },
    classList: { add: () => { highlighted = true }, remove() {} },
  }
  const target = messageJumpTarget('current-part', { sourceSessionId: 'old-part', messageId: 'event:12', role: 'response' })
  assert.equal(target.viewSessionId, 'current-part')
  assert.equal(target.sessionId, 'old-part')
  assert.equal(target.turn, undefined, 'an exact event ID does not invent a turn')
  jumpToMountedMessage({ querySelectorAll: () => [row] }, target, () => 'current-part', () => true)
  t.mock.timers.tick(1)
  assert.equal(centered, true)
  assert.equal(highlighted, true)
})

test('a palette response hit prefers the reply when its prompt has the same text', () => {
  const snippet = 'Repeat this phrase'
  const row = role => ({
    textContent: snippet,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = row('prompt')
  const reply = row('response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet, role: 'response' })
  assert.equal(findMessageRow(root, target), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
  assert.equal(findMessageRow(root, { ...target, role: 'prompt' }), prompt)
  assert.equal(findMessageRow({ querySelectorAll: () => [prompt] }, target, false), undefined)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }), reply)
  assert.equal(findMessageRow(root, { ...target, role: undefined, snippet: 'not rendered' }), prompt)
  assert.equal(findMessageRow(root, { ...target, snippet: 'not rendered' }, false), undefined)
})

test('a response hit matches text across adjacent DOM paragraphs', () => {
  const text = (value, role) => ({
    textContent: value,
    getAttribute: name => name === 'data-bt-message-session' ? 'session' : role,
  })
  const prompt = text('What happened?', 'prompt')
  const reply = text('It happened here.还有更多。', 'response')
  const root = { querySelectorAll: () => [prompt, reply] }
  const target = messageJumpTarget('session', { turn: 6, snippet: '…here. 还有', role: 'response' })
  assert.equal(findMessageRow(root, target, false), reply)
  assert.equal(findMessageRow(root, { ...target, synthetic: true }), reply)
})

test('a synthetic DM hit finds a unique response even when its guessed turn differs', () => {
  const reply = (sessionId, turn) => ({
    textContent: 'Background work is done.',
    getAttribute: name => ({
      'data-bt-message-session': sessionId, 'data-bt-message-turn': String(turn), 'data-bt-message-role': 'response',
    })[name],
  })
  const match = reply('dm', 2)
  const rows = [reply('other', 7), match]
  const root = { querySelectorAll: selector => selector === '[data-bt-message-session]' ? rows : rows.filter(row => selector === `[data-bt-message-turn="${row.getAttribute('data-bt-message-turn')}"]`) }
  const target = messageJumpTarget('dm', { turn: 7, snippet: 'Background work is done.', role: 'response', synthetic: true })
  assert.equal(findMessageRow(root, target), match)
  rows.pop()
  assert.equal(findMessageRow(root, target), undefined)
  rows.push(match, reply('dm', 3))
  assert.equal(findMessageRow(root, target), undefined)
  assert.equal(messageJumpTarget('group', { ...target, group: true }), null)
})
