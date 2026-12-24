const MAX_IMPORT_LINE = 8 * 1024 * 1024

export async function readChatImportStream(body, onLine) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (line.length > MAX_IMPORT_LINE) throw new Error('Invalid chat import response')
        if (line.trim() !== '') await onLine(JSON.parse(line))
      }
      if (pending.length > MAX_IMPORT_LINE || (done && pending.trim())) throw new Error('Invalid chat import response')
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
