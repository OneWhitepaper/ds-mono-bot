import { generatedImageRef } from '../../../ds-bot/src/shared/generated-image.js'

const nameOf = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path

const EMPTY_EVENTS = Object.freeze([])

export function visibleAgentEvents(events, hiddenTurns) {
  if (!Array.isArray(events)) return EMPTY_EVENTS
  if (!hiddenTurns?.length) return events
  const hidden = new Set(hiddenTurns)
  let activeTurn
  return events.filter(event => {
    if (event?.type === 'turn/start') activeTurn = event.data?.turn
    const show = !hidden.has(event?.data?.turn ?? activeTurn)
    if (event?.type === 'turn/end') activeTurn = undefined
    return show
  })
}

export function summarizeAgentEvents(events) {
  const sources = []
  const deliverables = []
  const changes = []
  const generated = new Set()
  for (const event of events ?? []) {
    if (!Number.isSafeInteger(event?.seq)) continue
    const { data } = event
    if (event.type === 'user/message' && data?.source?.kind === 'user') {
      const content = data?.content
      for (const [index, block] of (Array.isArray(content) ? content : []).entries()) {
        if (!['image', 'file'].includes(block?.type) || !block.attachment || typeof block.attachment !== 'object') continue
        sources.push({ key: `${event.seq}:${index}`, seq: event.seq, turn: data.turn, block, name: block.attachment.name })
      }
    } else if (event.type === 'deliverables/presented' && Array.isArray(data?.files)) {
      for (const [index, file] of data.files.entries()) {
        if (typeof file?.path !== 'string' || !file.path.trim()) continue
        deliverables.push({ key: `${event.seq}:${index}`, path: file.path, name: nameOf(file.path) })
      }
    } else if (event.type === 'workspace/changes') {
      changes.push({ seq: event.seq, time: event.time })
    } else if ((event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') && !(data?.message ?? data)?.isError) {
      const image = generatedImageRef(data?.meta)
      if (!image || generated.has(image.attachmentId)) continue
      generated.add(image.attachmentId)
      const { attachmentId, mediaType, width, height, bytes } = image
      deliverables.push({ key: `${event.seq}:generated`, generated: true,
        block: { type: 'image', attachment: { attachmentId, mediaType, width, height, bytes } },
      })
    }
  }
  const latestFiles = new Set()
  return {
    deliverables: deliverables.reverse().filter(entry => {
      if (!entry.path) return true
      if (latestFiles.has(entry.path)) return false
      latestFiles.add(entry.path)
      return true
    }),
    sources: sources.reverse(),
    changes: changes.reverse(),
  }
}

export function trajectoryOverview(events, rows) {
  const turns = new Map()
  let elapsedMs = 0
  let timedTurns = 0
  for (const event of events) {
    if (!Number.isFinite(event?.time)) continue
    const turn = event.data?.turn
    if (event.type === 'turn/start') turns.set(turn, event.time)
    else if (event.type === 'turn/end' && turns.has(turn)) {
      const start = turns.get(turn)
      turns.delete(turn)
      if (event.time >= start) { elapsedMs += event.time - start; timedTurns += 1 }
    }
  }
  return { count: rows.length, elapsedMs: timedTurns ? elapsedMs : null }
}
