import { sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'

import { decodeBase64ToBytes } from './image-cache.js'

const TEXT_PREVIEW_BYTES = 128 * 1024

export function libraryArtifactSource(source) {
  const { kind, projectName, conversationTitle, botName, roomName, publisherName, label } = source ?? {}
  const parts = kind === 'agent' ? [projectName, conversationTitle ?? label]
    : kind === 'bot' ? [botName ?? label, conversationTitle]
      : kind === 'room' ? [roomName ?? label, publisherName] : [label]
  return [...new Set(parts.filter(Boolean))]
}

export function libraryArtifactFilters({ from, until, archive }) {
  const fromTime = from ? new Date(`${from}T00:00:00`).getTime() : undefined
  const toTime = until ? new Date(`${until}T23:59:59.999`).getTime() : undefined
  if (Number.isNaN(fromTime) || Number.isNaN(toTime) || fromTime > toTime) return null
  return {
    ...(fromTime === undefined ? {} : { fromTime }),
    ...(toTime === undefined ? {} : { toTime }),
    ...(archive ? { archived: archive === 'archived' } : {}),
  }
}

export function libraryPreview(file) {
  if (!file) return null
  const preview = { ...file, path: file.path || file.name }
  const name = file.name?.toLowerCase() ?? ''
  if (file.kind === 'file') {
    preview.kind = file.mime === 'application/pdf' && file.base64 ? 'pdf' : 'binary'
    const textFile = file.mime?.startsWith('text/') || file.mime === 'application/json'
      || /\.(?:txt|md|markdown|csv|tsv|json)$/.test(name)
    if (textFile && typeof file.base64 === 'string') {
      const encodedLimit = Math.ceil(TEXT_PREVIEW_BYTES / 3) * 4
      const truncated = file.base64.length > encodedLimit || file.size > TEXT_PREVIEW_BYTES
      try {
        const bytes = decodeBase64ToBytes(file.base64.slice(0, encodedLimit)).subarray(0, TEXT_PREVIEW_BYTES)
        preview.text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
        preview.kind = 'text'
        if (truncated) preview.truncated = true
      } catch { /* Keep invalid text available for download. */ }
    }
  }
  if (preview.kind === 'text') {
    if (name.endsWith('.md') || name.endsWith('.markdown')) preview.kind = 'markdown'
    else if (name.endsWith('.csv') || name.endsWith('.tsv')) {
      preview.kind = 'table'
      preview.delimiter = name.endsWith('.tsv') ? '\t' : ','
    }
  }
  return preview
}

export function librarySourceTarget(source, room) {
  const group = source.kind === 'room'
  const roomId = group ? source.viewSessionId ?? source.id : undefined
  const viewSessionId = room?.sessionId ?? roomId ?? source.viewSessionId ?? source.sessionId
  const messageId = source.messageId ?? (group ? undefined : sessionEventMessageId(source.seq))
  const roomParts = group
    ? [...new Set([roomId, room?.sessionId, ...(room?.ownParts ?? []), source.sessionId].filter(Boolean))]
    : []
  return {
    viewSessionId,
    target: {
      sourceSessionId: group ? source.sessionId ?? roomId : source.sessionId,
      ...(messageId ? { messageId } : {}),
      ...(group ? { group: true, sessionIds: roomParts } : {}),
      ...(!group && Number.isSafeInteger(source.seq) ? { seq: source.seq } : {}),
      ...(Number.isSafeInteger(source.turn) ? { turn: source.turn } : {}),
    },
  }
}

export function libraryGrantGroups(workspaces, roster, grants, query = '', category = '') {
  const normalize = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase()
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean)
  const grouped = [
    ['workspace', workspaces],
    ['bot', roster.bots],
    ['room', roster.rooms],
  ]
  return grouped.filter(([kind]) => !category || kind === category).map(([kind, entries]) => {
    const items = new Map((entries ?? []).filter(entry => entry.id).map(entry => [entry.id, entry]))
    for (const grant of grants) {
      if (grant.kind === kind && !items.has(grant.id)) items.set(grant.id, { id: grant.id, name: grant.id, missing: true })
    }
    return { kind, items: [...items.values()].filter(item => {
      if (terms.length === 0) return true
      const text = normalize([item.name, item.role, item.id].join(' '))
      return terms.every(term => text.includes(term))
    }) }
  })
}

export function libraryFolderLabel(folder, folders) {
  const matches = folders.filter(item => item.name === folder.name)
  if (matches.length < 2) return folder.name
  return folder.path ?? `${folder.name} (${matches.findIndex(item => item.id === folder.id) + 1})`
}

export function mergeLibraryRows(previous, incoming, key) {
  const entries = new Map(previous.map(row => [row[key], row]))
  for (const row of incoming) entries.set(row[key], row)
  return [...entries.values()]
}
