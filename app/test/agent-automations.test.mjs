import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taskDraft, taskPatch } from '../ui/src/agent-automation-form.js'

test('a prompt-only edit does not reset a delay or rewrite a custom recurrence', () => {
  const base = { title: 'Report', prompt: 'Old prompt', target: { kind: 'session', sessionId: 'session' } }
  const rules = [
    { kind: 'after', afterSeconds: 300 },
    { kind: 'daily', time: '09:00:00.512', timeZone: 'America/Los_Angeles' },
    { kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
    { kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261201T090000\nRRULE:FREQ=MONTHLY' },
  ]
  for (const rule of rules) {
    const draft = taskDraft({ ...base, ...rule })
    assert.deepEqual(taskPatch({ ...draft, prompt: 'New instructions' }, draft), { prompt: 'New instructions' })
  }
})

test('a weekly edit sends the exact chosen time zone and retains its destination', () => {
  const base = taskDraft({ title: 'Report', prompt: 'Check the report.', kind: 'weekly', weekdays: [1, 5],
    timeZone: 'America/Los_Angeles', time: '09:00:09.550', target: { kind: 'new', workspaceId: 'workspace' },
  })
  assert.deepEqual(taskPatch({ ...base, weekdays: [1, 3, 5] }, base), {
    timing: { kind: 'weekly', weekly: { weekdays: [1, 3, 5], time: '09:00:09.550', time_zone: 'America/Los_Angeles' } },
  })
})

test('a one-time local task sends explicit date, time and zone to the engine', () => {
  const draft = { ...taskDraft(undefined, 'current-session'), kind: 'at', at: '2026-12-01T15:45', title: 'Report', prompt: 'Check the report.' }
  assert.deepEqual(taskPatch(draft), { title: 'Report', prompt: 'Check the report.', timing: { kind: 'at', at: {
    date: '2026-12-01', time: '15:45:00', time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  } }, target: { kind: 'session', sessionId: 'current-session' } })
})
