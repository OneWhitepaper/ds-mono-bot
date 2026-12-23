import { ALL_WORDS, mentionSpans } from '../../../../ds-bot/src/shared/mentions.js'
import type { Bot, CapabilityItem, Room } from '../../connection.ts'

export type ChatKind = 'bot' | 'room' | 'agent'
export type Trigger = { kind: 'mention' | 'command'; start: number; end: number; query: string }
export type Choice = { id: string; label: string; description?: string; text: string }

export function mentionChoices(kind: ChatKind, bot: Bot | undefined, room: Room | undefined, bots: Bot[], everyone: string): Choice[] {
  const members = new Set(room?.members ?? [])
  const choices = bots.filter(entry => kind === 'room' ? members.has(entry.id) : kind === 'bot' && entry.id !== bot?.id && !entry.hidden)
    .map(entry => ({ id: entry.id, label: entry.name, description: entry.role, text: '@' + entry.name }))
  if (kind === 'room' && choices.length > 1) choices.push({ id: 'everyone', label: everyone, description: undefined, text: '@everyone' })
  return choices
}

export function skillChoices(members: Bot[], capabilities: CapabilityItem[]): Choice[] {
  const byName = new Map(capabilities.map(capability => [capability.name, capability]))
  const enabled = new Set(members.flatMap(member => member.capabilities ?? []))
  const choices: Choice[] = []
  for (const name of enabled) {
    const entry = byName.get(name)
    if (entry?.kind === 'pack') { for (const item of entry.items ?? []) enabled.add(item) }
    if (entry?.kind === 'skill' && entry.approved !== false && entry.status !== 'needs-approval') {
      choices.push({ id: 'skill:' + name, label: name, description: entry.description, text: '/' + name })
    }
  }
  return choices
}

export function composerTrigger(text: string, caret: number, mentions: Choice[]): Trigger | null {
  const before = text.slice(0, caret)
  if (/^\s*\/[^\s\/]*$/u.test(before)) {
    const start = before.indexOf('/')
    return { kind: 'command', start, end: caret, query: before.slice(start + 1) }
  }
  const start = before.lastIndexOf('@')
  if (start < 0 || (start > 0 && !/\s/u.test(text[start - 1]))) return null
  const query = before.slice(start + 1)
  if (/[@\r\n]/u.test(query) || /\s$/u.test(query)) return null
  const names = mentions.map(choice => ({ name: choice.text.slice(1) }))
  const known = mentionSpans(text, names).find(span => span.start === start && span.end >= caret)
  if (known !== undefined) return { kind: 'mention', start, end: known.end, query }
  const needle = query.toLowerCase()
  const matchesEveryone = mentions.some(choice => choice.id === 'everyone') && ALL_WORDS.some(word => word.startsWith(needle))
  if (!matchesEveryone && !names.some(({ name }) => name.toLowerCase().includes(needle))) return null
  const probe = text.slice(0, start + 1) + 'PickerProbe ' + text.slice(caret)
  if (!mentionSpans(probe, [{ name: 'PickerProbe' }]).some(span => span.start === start)) return null
  return { kind: 'mention', start, end: caret, query }
}

export function pickerChoices(trigger: Trigger, choices: Choice[]): Choice[] {
  const query = trigger.query.toLowerCase()
  const rank = (choice: Choice) => {
    if (choice.id === 'everyone') {
      if (ALL_WORDS.includes(query)) return 0
      if (ALL_WORDS.some(word => word.startsWith(query))) return 1
    }
    const token = choice.text.slice(1).toLowerCase()
    const label = choice.label.toLowerCase()
    if (token === query) return 0
    if (token.startsWith(query) || label.startsWith(query)) return 1
    if (token.includes(query) || label.includes(query)) return 2
    return 3
  }
  return choices.filter(choice => rank(choice) < 3).sort((a, b) => rank(a) - rank(b))
}

export function insertChoice(draft: string, trigger: Trigger, choice: Choice, mentions: Choice[]) {
  const head = draft.slice(0, trigger.start) + choice.text
  let end = trigger.end
  if (trigger.kind === 'command') {
    const suffix = draft.slice(end).match(/^[^\s\/]+/u)?.[0] ?? ''
    if ((draft.slice(trigger.start, end) + suffix).toLowerCase() === choice.text.toLowerCase()) end += suffix.length
  }
  const tail = draft.slice(end)
  let separator = /^\s/u.test(tail) ? '' : ' '
  if (trigger.kind === 'mention') {
    const names = mentions.map(item => ({ name: item.text.slice(1) }))
    const spans = mentionSpans(head + separator + tail, names)
    if (spans.some(span => span.start === trigger.start && span.end > head.length)) separator += '  '
  }
  return { text: head + separator + tail, caret: head.length + separator.length + Number(separator === '') }
}

export function estimateCaret(before: string, after: string, previous: number) {
  if (previous === before.length && after.startsWith(before)) return after.length
  let prefix = 0
  while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (suffix < Math.min(before.length, after.length) - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix += 1
  return after.length - suffix
}

export function commandParts(draft: string) {
  const [, command, argument] = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/u.exec(draft) ?? []
  return [command?.toLowerCase(), argument?.trim() ?? ''] as const
}
