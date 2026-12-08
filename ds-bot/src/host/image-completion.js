import { isDeepStrictEqual } from 'node:util'
import { generatedImageRef, isImageTool } from '../shared/generated-image.js'
import { MAX_IMAGE_OUTPUTS } from './image-count.js'
import { passiveInput } from './workflows/context.js'

const validId = id => typeof id === 'string' && id.length > 0
const programTool = 'run_code'

// A tool body can finish before a sibling's output or enclosing PTC program
// passes Harness finalization. Only use the settled, ordered session evidence.
export function completedImageBatch(request) {
  const { tool, count, tail, number: turn, seq } = request ?? {}
  // At the spending cap, the parsed count may represent a longer or unnumbered request.
  if (request?.imagesOnly !== true || !isImageTool(tool) || !Number.isSafeInteger(count)
    || count < 1 || count >= MAX_IMAGE_OUTPUTS || !Number.isSafeInteger(turn) || !Number.isSafeInteger(seq)
    || !Array.isArray(tail)) return false

  const native = new Map()
  const nested = new Map()
  let lastSeq = seq
  let images = 0
  for (const event of tail) {
    if (!Number.isSafeInteger(event?.seq) || event.seq <= lastSeq || typeof event.type !== 'string') return false
    const { type, data } = event
    lastSeq = event.seq
    if (type === 'assistant/message') {
      if (data?.turn !== turn || !Number.isSafeInteger(data.step) || data.interrupted
        || !Array.isArray(data.message?.content)) return false
      for (const block of data.message.content) {
        if (block?.type !== 'tool-call') continue
        if (!validId(block.id) || native.has(block.id) || nested.has(block.id)
          || (block.name !== tool && block.name !== programTool) || typeof block.arguments !== 'string') return false
        native.set(block.id, { name: block.name, args: block.arguments, step: data.step, children: 0 })
      }
    } else if (type === 'tool/call') {
      const call = native.get(data?.callId)
      if (!call || call.start !== undefined || data.turn !== turn || data.step !== call.step
        || data.name !== call.name || data.arguments !== call.args) return false
      call.start = event.seq
    } else if (type === 'tool/result') {
      const id = data?.message?.toolCallId
      const call = native.get(id)
      if (!call || call.start === undefined || call.done || data.turn !== turn || data.step !== call.step
        || data.message.source?.kind !== 'tool' || data.message.source.callId !== id
        || event.surfaceOp !== 'append' || event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== call.start
        || data.message.isError !== false || data.error !== undefined) return false
      if (call.name === programTool) {
        if (call.children === 0) return false
      } else {
        if (!generatedImageRef(data.meta)) return false
        images++
      }
      call.done = true
    } else if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      const { rootCallId, parentCallId, subCallId, name, arguments: args } = data ?? {}
      const parent = native.get(parentCallId)
      if (!parent || parent.name !== programTool || parent.start === undefined || parent.done
        || rootCallId !== parentCallId || name !== tool || !validId(subCallId) || native.has(subCallId)) return false
      const call = nested.get(subCallId)
      if (type === 'tool/ptc-dispatch-start') {
        if (call) return false
        nested.set(subCallId, { parentCallId, args })
        parent.children++
      } else {
        if (!call || call.parentCallId !== parentCallId || call.done || !isDeepStrictEqual(args, call.args)
          || data.isError !== false || data.error !== undefined || !generatedImageRef(data.meta)) return false
        call.done = true
        images++
      }
    } else if (type.startsWith('tool/') || type === 'turn/start' || type === 'turn/end'
      || type === 'user/message' && !passiveInput(data)) return false
  }
  return images === count && [...native.values(), ...nested.values()].every(call => call.done)
}
