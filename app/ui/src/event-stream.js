const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024

function parseEvent(block) {
  let event = 'message'
  const data = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7)
    else if (line.startsWith('data: ')) data.push(line.slice(6))
  }
  if (data.length === 0) return undefined
  try { return { event, data: JSON.parse(data.join('\n')) } } catch { return undefined }
}

export async function readEventStream(body, onParsed) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll('\r\n', '\n')
      let start = 0
      for (let end = buffer.indexOf('\n\n', start); end >= 0; end = buffer.indexOf('\n\n', start)) {
        const parsed = parseEvent(buffer.slice(start, end))
        start = end + 2
        if (parsed !== undefined && onParsed(parsed.event, parsed.data) === false) {
          await reader.cancel().catch(() => {})
          return
        }
      }
      if (start > 0) buffer = buffer.slice(start)
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        await reader.cancel().catch(() => {})
        throw new Error('SSE buffer limit exceeded')
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
}
