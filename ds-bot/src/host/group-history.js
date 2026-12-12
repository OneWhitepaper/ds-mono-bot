import { GROUP_LINE_READ, ROOM_REPLY_TIMEOUT_MS, SOURCE_KIND, TEXT_KEPT } from './constants.js'
import { reminderPrompts, textOf } from './text.js'
import { mergeFileSources } from '../shared/file-sources.js'
import { REPLY_ELISION, parseReplies, presentedFiles, relayRange } from '../shared/group-replies.js'
import { viaOf } from '../shared/im-platforms.js'

const BACKFILL_WINDOW = 5
const POST_HEADER = /^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/
export const fileLine = file => `[File "${file.name}" (${file.bytes} bytes) attached]`
export const sourceFields = value => value?.length ? { fileSources: value } : {}

function legacyNoticeRecord(reply, time) {
  const botId = reply.botId
  if (reply.kind === 'goal') {
    const { who: _who, kind: _kind, seq: _seq, time: _time, about: _about, botId: _botId, name: _name, color: _color, ...fields } = reply
    return { who: 'MoMo bot', kind: 'notice', reason: 'goal', ...fields, ...time }
  }
  if (reply.kind === 'paused') {
    return {
      who: 'MoMo bot', kind: 'notice', reason: 'paused',
      ...(reply.idle !== undefined ? { idle: reply.idle } : {}),
      ...(reply.name ? { from: reply.name } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.count !== undefined ? { count: reply.count } : {}),
      ...(reply.limit !== undefined ? { limit: reply.limit } : {}),
      ...(Array.isArray(reply.names) ? { names: reply.names } : {}),
      ...time,
    }
  }
  if (reply.kind === 'failed') {
    return {
      who: 'MoMo bot', kind: 'notice', reason: 'failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.code !== undefined ? { code: reply.code } : {}),
      ...(reply.status !== undefined ? { status: reply.status } : {}),
      ...(reply.text !== undefined ? { message: reply.text, detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'helper-failed') {
    return {
      who: 'MoMo bot', kind: 'notice', reason: 'helper-failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.stopReason ? { stopReason: reply.stopReason } : {}),
      ...(reply.helper ? { helper: reply.helper } : {}),
      ...(reply.text !== undefined ? { detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'missed' || reply.kind === 'admin-passed') {
    return {
      who: 'MoMo bot', kind: 'notice', reason: reply.kind,
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.kind === 'missed' ? { minutes: reply.minutes ?? Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) } : {}),
      ...time,
    }
  }
  if (reply.kind === 'folder') {
    return {
      who: 'MoMo bot', kind: 'notice', reason: 'folder',
      ...(reply.path ? { path: reply.path } : {}),
      ...(reply.text !== undefined ? { text: reply.text } : {}),
      ...time,
    }
  }
  return {
    who: 'MoMo bot', kind: 'notice', reason: reply.kind,
    ...(reply.name ? { names: [reply.name] } : {}),
    ...(botId ? { about: botId } : {}),
    ...(reply.text !== undefined ? { text: reply.text } : {}),
    ...time,
  }
}

export function extractGroupSessionLines(events, botNameOf = () => undefined) {
  const lines = []
  const relayCalls = new Set()
  for (const event of events) {
    if (event?.type === 'user/message') {
      const source = event.data?.source
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
      const time = Number.isFinite(event.time) ? { time: event.time } : {}
      if (source?.kind === 'user') {
        const text = [textOf(content), ...files.map(fileLine)].filter(Boolean).join('\n')
        const via = viaOf(source)
        lines.push({ who: 'User', text, ...(files.length > 0 ? { files } : {}), ...(via === undefined ? {} : { via }), ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === 'schedule') {
        const prompts = reminderPrompts(textOf(content))
        const text = prompts.length > 0 ? prompts.join('\n') : textOf(content)
        lines.push({ who: 'User', schedule: true, text, ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === SOURCE_KIND && source.role === 'post') {
        if (source.logged !== undefined || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true || source.resumedPause === true) continue
        const raw = textOf(content).replace(POST_HEADER, '')
        const text = [raw, ...files.map(fileLine)].filter(Boolean).join('\n')
        const presented = presentedFiles(source.presented)
        const botId = source.senderSessionId
        const who = source.senderName ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), text, ...(files.length > 0 ? { files } : {}), ...(source.externalPost === true && Number.isInteger(source.length) ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...sourceFields(mergeFileSources(source.fileSources)), ...(source.duration === undefined ? {} : { duration: source.duration }), ...time })
      }
      continue
    }
    if (event?.type === 'tool/call') {
      const name = event.data?.name
      if (name === 'group_relay' || (name === 'run_code' && String(event.data?.arguments ?? '').includes('group_relay'))) {
        if (event.data?.callId !== undefined) relayCalls.add(event.data.callId)
      }
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    if (!relayCalls.has(callId)) continue
    relayCalls.delete(callId)
    const raw = textOf(event.data?.message?.content)
    if (relayRange(raw) !== undefined) continue
    const parsed = parseReplies(raw)
    if (parsed.broken) lines.push({ gap: true })
    for (const reply of parsed.replies) {
      if (!reply || typeof reply !== 'object' || reply.kind === 'working' || reply.kind === 'approval') continue
      const time = Number.isFinite(reply.time) ? { time: reply.time } : {}
      if (reply.kind === 'user') {
        lines.push({ who: 'User', text: reply.text ?? '', ...(reply.via ? { via: reply.via } : {}), ...time })
      } else if (reply.kind === undefined) {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        const presented = presentedFiles(reply.presented)
        lines.push({ who, ...(botId ? { botId } : {}), text: reply.text ?? '', ...(presented.length > 0 ? { presented } : {}), ...sourceFields(mergeFileSources(reply.fileSources)), ...time })
      } else if (reply.kind === 'lookup' || reply.kind === 'done' || reply.kind === 'stopped' || reply.kind === 'cut' || reply.kind === 'resumed') {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), kind: reply.kind, text: reply.text ?? '', ...time })
      } else {
        lines.push(legacyNoticeRecord(reply, time))
      }
    }
    if (parsed.broken) lines.push({ gap: true })
  }
  return lines
}

function sameSessionLine(a, b) {
  if (a?.gap === true || b?.gap === true) return false
  if ((a.kind ?? undefined) !== (b.kind ?? undefined)) return false
  if (a.kind !== undefined) {
    if (a.kind === 'notice' && a.reason !== b.reason) return false
    return a.botId === undefined || b.botId === undefined || a.botId === b.botId
  }
  const userA = a.botId === undefined && a.who === 'User'
  const userB = b.botId === undefined && b.who === 'User'
  if (userA !== userB) return false
  if (!userA && a.botId !== undefined && b.botId !== undefined && a.botId !== b.botId) return false
  if (!userA && (a.botId === undefined || b.botId === undefined) && a.who !== b.who) return false
  const textA = String(a.text ?? '')
  const textB = String(b.text ?? '')
  if (textA === textB) return true
  if (textA !== '' && textB !== '') return textA.startsWith(textB) || textB.startsWith(textA)
  return userA && textA === '' && b.images !== undefined
}

export function alignGroupSessionLines(sessionLines, kept) {
  if (sessionLines.length === 0) return []
  const sorted = [...kept].filter(record => Number.isInteger(record?.seq)).sort((a, b) => a.seq - b.seq)
  if (sorted.length === 0) {
    const end = sessionLines.findIndex(line => line.gap === true)
    const prefix = end === -1 ? sessionLines : sessionLines.slice(0, end)
    return prefix.map((line, index) => ({ ...line, seq: index + 1 }))
  }
  const oldestSeq = sorted[0].seq
  const anchors = [0]
  const firstMessage = sorted.findIndex(line => line.kind === undefined)
  if (firstMessage > 0) anchors.push(firstMessage)
  for (const anchor of anchors) {
    const win = Math.min(BACKFILL_WINDOW, sorted.length - anchor)
    if (win <= 0) continue
    const candidates = []
    for (let idx = 0; idx <= sessionLines.length - win; idx += 1) {
      let ok = true
      for (let offset = 0; offset < win; offset += 1) {
        if (!sameSessionLine(sessionLines[idx + offset], sorted[anchor + offset])) { ok = false; break }
      }
      if (ok) candidates.push(idx)
    }
    if (candidates.length === 0) continue
    const target = sorted[anchor]
    const best = candidates.reduce((pick, idx) => {
      const dist = Math.abs(idx - (target.seq - 1))
      const pickDist = Math.abs(pick - (target.seq - 1))
      if (dist !== pickDist) return dist < pickDist ? idx : pick
      const gap = Math.abs((sessionLines[idx].time ?? 0) - (target.time ?? 0))
      const pickGap = Math.abs((sessionLines[pick].time ?? 0) - (target.time ?? 0))
      return gap < pickGap ? idx : pick
    })
    const recovered = []
    for (let i = best - 1; i >= 0; i -= 1) {
      if (sessionLines[i]?.gap === true) break
      const seq = target.seq - (best - i)
      if (seq >= 1 && seq < oldestSeq) recovered.push({ ...sessionLines[i], seq })
    }
    return recovered.reverse()
  }
  return undefined
}

const jsonText = text => JSON.stringify(text).slice(1, -1)
const isLegacyReply = record => record.kind === undefined && record.session !== true
  && typeof record.botId === 'string' && typeof record.text === 'string'
function hasCompleteText(record) {
  const length = record.text.length
  if (record.length !== undefined) return length === record.length
  return length !== TEXT_KEPT && length !== TEXT_KEPT - 1
    && length !== GROUP_LINE_READ && length !== GROUP_LINE_READ - 1
}
const isKeptReply = record => isLegacyReply(record) && hasCompleteText(record)
const matchesOpening = (record, opening, partial) => (partial ? record.text.startsWith(opening) : record.text === opening)
  || (!hasCompleteText(record) && opening.startsWith(record.text))

export function restoreTrimmedReplies(replies, records) {
  const restored = []
  for (const reply of replies) {
    if (!reply || typeof reply !== 'object' || reply.__omitted__) return null
    const marker = typeof reply.text === 'string' ? REPLY_ELISION.exec(reply.text) : null
    if (marker === null) { restored.push(reply); continue }
    const head = reply.text.slice(0, marker.index)
    const tail = reply.text.slice(marker.index + marker[0].length)
    const omitted = Number(marker[1])
    if (reply.kind !== undefined || head.length !== 220 || tail.length !== 80 || omitted <= 100 || REPLY_ELISION.test(tail)) return null
    const length = head.length + omitted + tail.length
    const matches = records.filter((record) => {
      if (!isLegacyReply(record) || record.botId !== reply.botId || !matchesOpening(record, head, true)) return false
      if (!hasCompleteText(record)) return record.length === undefined || record.length === length
      return record.text.length === length && record.text.endsWith(tail)
    })
    if (matches.length !== 1 || !hasCompleteText(matches[0])) return null
    restored.push({ ...reply, text: matches[0].text })
  }
  return restored
}

export function restoreRelayWindow(preview, records, marker, rowOf) {
  const suffix = preview.slice(marker.index + marker[0].length)
  if (REPLY_ELISION.test(suffix)) return null
  const head = preview.slice(0, marker.index)
  const before = parseReplies(head).replies
  const tailFragment = /^((?:[^"\\]|\\.)*)"/.exec(suffix)
  if (tailFragment === null) return null
  let after
  try { after = JSON.parse(`{"replies":[{"text":"${suffix}`).replies } catch { return null }
  if (!Array.isArray(after) || after.some(reply => !reply || typeof reply !== 'object' || reply.__omitted__)) return null
  const tail = after[0]?.text
  if (typeof tail !== 'string' || tail.length < 16 || after[0].kind !== undefined) return null

  let partial
  const headFragment = /"text"\s*:\s*"((?:[^"\\]|\\.)*)$/.exec(head)
  if (headFragment !== null) {
    try { partial = JSON.parse(`${head}"}]}`).replies.at(-1) } catch { return null }
  }
  const first = partial ?? before.findLast(reply => reply?.kind === undefined && typeof reply?.botId === 'string' && typeof reply.text === 'string')
  if (typeof first?.text !== 'string' || first.text.length < 16 || first.kind !== undefined) return null
  const starts = records.filter(record => isLegacyReply(record) && record.botId === first.botId
    && matchesOpening(record, first.text, partial !== undefined))
  const ends = records.filter(record => isKeptReply(record) && jsonText(record.text).endsWith(tailFragment[1])
    && (after[0].botId === undefined || record.botId === after[0].botId))
  if (starts.length !== 1 || ends.length !== 1 || ends[0].seq < starts[0].seq) return null
  const span = records.slice(records.indexOf(starts[0]), records.indexOf(ends[0]) + 1)
  if (!span.every((record, i) => isKeptReply(record) && record.seq === starts[0].seq + i)) return null
  const hiddenText = span.reduce((length, record) => length + jsonText(record.text).length, 0)
    - (headFragment?.[1].length ?? jsonText(first.text).length) - tailFragment[1].length
  const omitted = Number(marker[1])
  if (span.length === 1) {
    if (partial === undefined || first.text.length + tail.length >= span[0].text.length || hiddenText !== omitted) return null
  } else if (hiddenText >= omitted) return null
  const missing = partial === undefined ? span.slice(1) : span
  return [...before, ...missing.map(rowOf), ...after.slice(1)]
}
