import { stripTypeScriptTypes } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'
import { Host, Runtime } from 'psychoscript'

const { source, validateOnly, toolNames, info, timeoutMs } = workerData
const replies = new Map()
let sequence = 0
const invoke = (name, args) => {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    replies.set(id, { resolve, reject })
    parentPort.postMessage({ id, name, args })
  })
}
parentPort.on('message', ({ id, value, error }) => {
  const reply = replies.get(id)
  if (!reply) return
  replies.delete(id)
  if (error !== undefined) reply.reject(Host.fail('CheckError', error))
  else reply.resolve(value)
})

function binding(name) {
  return Host.fn(args => invoke(name, args), { type: 'async' })
}

try {
  const runtime = Runtime.make({
    limits: { timeoutMs, maxOutputBytes: 16_384 },
    globals: () => ({
      process: undefined, require: undefined, fetch: undefined, Buffer: undefined, globalThis: undefined,
      eval: undefined, Function: undefined,
      tools: Object.fromEntries(toolNames.map(name => [name, binding(name)])),
      state: Object.fromEntries(['get', 'set', 'delete', 'keys'].map(name => [name, binding('state.' + name)])),
      task: { info: Host.fn(() => info) },
    }),
  })
  // Compile only. The script is interpreted with the declared globals above.
  const stripped = stripTypeScriptTypes('(async () => {\n' + source + '\n})()')
  const compiled = runtime.compile(stripped)
  if (!compiled.ok) throw new Error(compiled.error.message)
  if (validateOnly) parentPort.postMessage({ done: true, value: null })
  else {
    const result = await runtime.program(compiled.value).run()
    if (result.ok !== true || result.truncated) {
      throw new Error(result.ok === false ? result.error.message : 'Check result exceeds its byte limit.')
    }
    parentPort.postMessage({ done: true, value: result.value })
  }
} catch (error) {
  parentPort.postMessage({ done: true, error: String(error?.message ?? error).slice(0, 2048) })
}
