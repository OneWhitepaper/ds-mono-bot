const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const pad = digit => String(digit).padStart(2, '0')

export function localInput(value) {
  const at = new Date(value)
  if (!Number.isFinite(at.getTime())) return ''
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`
}

export function taskDraft(task, sessionId) {
  return {
    title: task?.title ?? '',
    prompt: task?.prompt ?? '',
    kind: task?.kind ?? 'daily',
    at: localInput(task?.scheduledAt ?? Date.now() + 3_600_000),
    afterSeconds: String(task?.afterSeconds ?? 300),
    everySeconds: String(task?.everySeconds ?? 3600),
    clock: task?.time ?? '09:00',
    zone: task?.timeZone ?? localZone(),
    weekdays: task?.weekdays ?? [1, 2, 3, 4, 5],
    expression: task?.expression ?? '',
    rrule: task?.rrule ?? '',
    targetKind: task?.target?.kind ?? (sessionId === undefined ? 'new_once' : 'session'),
    targetSessionId: task?.target?.sessionId ?? sessionId ?? '',
    workspaceId: task?.target?.workspaceId ?? '',
  }
}

const withSeconds = clock => clock.length === 5 ? `${clock}:00` : clock
export function draftTiming(draft) {
  const { kind } = draft
  switch (kind) {
    case 'at': {
      const [date, time = ''] = draft.at.split('T')
      return { kind, at: { date, time: withSeconds(time), time_zone: localZone() } }
    }
    case 'after': return { kind, after_seconds: Number(draft.afterSeconds) }
    case 'every': return { kind, every_seconds: Number(draft.everySeconds) }
    case 'daily': return { kind, daily: { time: withSeconds(draft.clock), time_zone: draft.zone.trim() } }
    case 'weekly': return { kind, weekly: { time: withSeconds(draft.clock), time_zone: draft.zone.trim(), weekdays: draft.weekdays } }
    case 'cron': return { kind, cron: { expression: draft.expression.trim(), time_zone: draft.zone.trim() } }
    case 'rrule': return { kind, rrule: draft.rrule.trim() }
    default: throw new TypeError('Unknown schedule kind')
  }
}

function draftTarget(draft) {
  return draft.targetKind === 'session' ? { kind: 'session', sessionId: draft.targetSessionId }
    : { kind: draft.targetKind, ...(draft.workspaceId ? { workspaceId: draft.workspaceId } : {}) }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export function taskPatch(draft, baseline) {
  const patch = {}
  if (draft.title.trim() !== baseline?.title.trim()) patch.title = draft.title.trim()
  if (draft.prompt.trim() !== baseline?.prompt.trim()) patch.prompt = draft.prompt.trim()
  const timing = draftTiming(draft)
  if (!baseline || !same(timing, draftTiming(baseline))) patch.timing = timing
  const target = draftTarget(draft)
  if (!baseline || !same(target, draftTarget(baseline))) patch.target = target
  return patch
}
