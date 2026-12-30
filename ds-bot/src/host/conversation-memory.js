import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { replaceFile } from './files.js'
import { cleanEntry, looksSecret, MEMORY_LIMITS } from './memory-entries.js'
import { output } from './tools.js'

const SOURCE = 'bot-conversation-memory'
const MAX_ENTRIES = 100
const fail = (message, code = 'memory/refused') => Object.assign(new Error(message), { code })
const safe = value => createHash('sha256').update(String(value)).digest('hex')

export function install(rt) {
  const queues = new Map()
  const enabled = () => rt.config?.memory !== false
  const thread = (bot, id) => id === bot.id ? { id: bot.id, sessionId: bot.sessionId ?? bot.id, segments: bot.segments ?? [] }
    : (bot.conversations ?? []).find(conversation => conversation.id === id)
  const identify = sessionId => {
    if (rt.groupOwners?.has(sessionId) || rt.taskOwners?.get(sessionId)?.roomId) return undefined
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (!bot) return undefined
    const task = bot.tasks?.find(item => item.sessionId === sessionId || item.segments?.some(part => part.sessionId === sessionId))
    const id = task?.conversationId ?? task?.parentConversationId
    if (id && thread(bot, id)) return { bot, conversationId: id }
    const conversation = (bot.conversations ?? []).find(item => item.id === sessionId || item.sessionId === sessionId || item.segments?.some(part => part.sessionId === sessionId))
    if (conversation) return { bot, conversationId: conversation.id }
    if (sessionId === bot.id || sessionId === (bot.sessionId ?? bot.id) || bot.segments?.some(part => part.sessionId === sessionId)) return { bot, conversationId: bot.id }
    return undefined
  }
  const target = (body, options = {}, writing = false) => {
    if (!enabled()) throw fail('Memory is turned off on this host.')
    const caller = options.callerSessionId ? identify(options.callerSessionId) : undefined
    if (options.callerSessionId && !caller) throw fail('Only a Bot conversation may use conversation memory.')
    if (caller && body.botId && body.botId !== caller.bot.id) throw fail('Bots may read and write notes only in their own conversations.')
    const bot = caller?.bot ?? rt.botOf(body.botId)
    if (!bot) throw fail('Unknown Bot.')
    const conversationId = body.conversationId ?? caller?.conversationId
    const conversation = thread(bot, conversationId)
    if (!conversation) throw fail('Unknown conversation.')
    if (writing && conversation.archived) throw fail('Restore this archived conversation before changing its notes.', 'memory/readonly')
    return { bot, conversationId, path: join(rt.home, 'memory', 'bots', /^[\w-]{1,128}$/.test(bot.id) ? bot.id : safe(bot.id).slice(0, 32), 'conversations', `${safe(conversationId)}.json`) }
  }
  const read = async destination => {
    try {
      const stored = JSON.parse(await readFile(destination.path, 'utf8'))
      if (stored.version !== 1 || !Number.isInteger(stored.revision) || !Array.isArray(stored.entries)
        || !stored.entries.every(entry => typeof entry?.id === 'string' && typeof entry.text === 'string' && Number.isFinite(entry.createdAt) && Number.isFinite(entry.updatedAt))) throw new Error('Invalid conversation memory data')
      return { revision: stored.revision, entries: stored.entries }
    } catch (error) {
      if (error?.code === 'ENOENT') return { revision: 0, entries: [] }
      throw fail('Conversation notes could not be read. The existing file was left unchanged.', 'memory/unreadable')
    }
  }
  const formatNotes = entries => `## This conversation's notes\nThese notes belong only to this conversation. Bot-wide memory is separate.\n${entries.map(entry => `- [${entry.id}] ${entry.text}`).join('\n')}`
  const checkWritable = () => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw fail(`Conversation notes cannot be saved: ${reason}`, 'memory/readonly')
    if (rt.teamWriteAccess && !rt.teamWriteAccess()) throw fail('This host cannot save conversation notes.', 'memory/readonly')
  }
  async function readConversationMemory(body = {}, options = {}) {
    await rt.load()
    const destination = target(body, options)
    await queues.get(destination.path)
    return { botId: destination.bot.id, conversationId: destination.conversationId, ...(await read(destination)) }
  }
  async function writeConversationMemory(body = {}, options = {}) {
    await rt.load()
    const destination = target(body, options, true)
    const job = (queues.get(destination.path) ?? Promise.resolve()).then(async () => {
      checkWritable()
      const current = await read(destination)
      if (body.expectedRevision !== undefined && body.expectedRevision !== current.revision) throw fail('These notes changed. Reload them before saving.', 'memory/stale')
      let entries = current.entries
      if (body.remove === true) {
        if (typeof body.id !== 'string' || !entries.some(entry => entry.id === body.id)) throw fail('This note no longer exists.', 'memory/stale')
        entries = entries.filter(entry => entry.id !== body.id)
      } else {
        const text = cleanEntry(body.text)
        if (!text || text.length > MEMORY_LIMITS.entry) throw fail(`A note needs 1 to ${MEMORY_LIMITS.entry} characters.`)
        if (looksSecret(text)) throw fail('Notes cannot contain keys, tokens, passwords or identity numbers.')
        const now = Date.now()
        const existing = body.id === undefined ? undefined : entries.find(entry => entry.id === body.id)
        if (body.id !== undefined && !existing) throw fail('This note no longer exists.', 'memory/stale')
        const duplicate = entries.find(entry => entry.text === text && entry.id !== body.id)
        if (duplicate) return { botId: destination.bot.id, conversationId: destination.conversationId, ...current }
        if (!existing && entries.length >= MAX_ENTRIES) throw fail('This conversation has 100 notes. Update or remove an existing note first.')
        const note = { id: existing?.id ?? randomUUID(), text, createdAt: existing?.createdAt ?? now, updatedAt: now }
        entries = existing ? entries.map(entry => entry.id === existing.id ? note : entry) : [...entries, note]
        if (entries.reduce((size, entry) => size + entry.text.length, 0) > 12_000) throw fail('These notes are full. Update or remove an existing note first.')
      }
      const next = { version: 1, revision: current.revision + 1, entries }
      const directory = join(destination.path, '..')
      await mkdir(directory, { recursive: true })
      const temp = `${destination.path}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
        checkWritable()
        target({ botId: destination.bot.id, conversationId: destination.conversationId }, options, true)
        await replaceFile(temp, destination.path, checkWritable)
      } finally {
        await unlink(temp).catch(() => {})
      }
      rt.notifyLive?.('memoryNews')
      return { botId: destination.bot.id, conversationId: destination.conversationId, revision: next.revision, entries: next.entries }
    })
    const settled = job.catch(() => {})
    queues.set(destination.path, settled)
    settled.finally(() => { if (queues.get(destination.path) === settled) queues.delete(destination.path) })
    return job
  }
  async function conversationNotesForSession(sessionId) {
    const found = identify(sessionId)
    if (!found || !enabled()) return ''
    const view = await readConversationMemory({ botId: found.bot.id, conversationId: found.conversationId })
    return view.entries.length === 0 ? '' : formatNotes(view.entries)
  }
  const conversationMemoryTool = async (action, args, sessionId) => {
    if (!sessionId) throw fail('Only a Bot conversation may use conversation memory.')
    const options = { callerSessionId: sessionId }
    const view = await readConversationMemory({}, options)
    if (action === 'read') {
      const terms = String(args.query ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean)
      return { ...view, entries: view.entries.filter(entry => terms.every(term => entry.text.toLocaleLowerCase().includes(term))) }
    }
    const match = action === 'delete' ? args.entry : args.replace
    const matches = match === undefined || String(match).trim() === '' ? [] : view.entries.filter(entry => entry.text.toLocaleLowerCase().includes(String(match).trim().toLocaleLowerCase()))
    if (match && matches.length !== 1) throw fail(matches.length > 1 ? 'Several conversation notes match. Use the exact text.' : 'No conversation note matches that text.', 'memory/no-match')
    return writeConversationMemory({ ...view, text: args.text, id: matches[0]?.id, expectedRevision: view.revision, ...(action === 'delete' ? { remove: true } : {}) }, options)
  }
  const conversationMemoryEndpoint = async (endpoint, body) => {
    if (endpoint === 'conversation-memory-view') return readConversationMemory(body)
    if (endpoint === 'conversation-memory-save') return writeConversationMemory(body)
    if (endpoint === 'conversation-memory-delete') return writeConversationMemory({ ...body, remove: true })
    throw fail('Unknown conversation memory endpoint.')
  }
  rt.ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || !Array.isArray(decision.messages) || !enabled()) return decision
    const found = identify(agent.id)
    if (!found) return decision
    const view = await readConversationMemory({ botId: found.bot.id, conversationId: found.conversationId })
    let history = []
    try { history = agent.session?.deriveMessages?.() ?? [] } catch { /* current decision remains available */ }
    const latest = [...history, ...decision.messages].findLast(message => message.source?.kind === SOURCE && message.source?.conversationId === found.conversationId)
    if (latest?.source?.revision === view.revision || view.entries.length === 0 && latest === undefined) return decision
    const text = view.entries.length ? formatNotes(view.entries) : '## This conversation\'s notes\nThe notes previously supplied for this conversation have been removed.'
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: SOURCE, conversationId: found.conversationId, revision: view.revision } })
    return { ...decision, messages: [message, ...decision.messages] }
  })
  if (enabled()) rt.teamTools.push(defineTool({
    name: 'conversation_notes',
    description: 'Read or change notes belonging to one of your own conversations. These project-specific notes are separate from Bot-wide bot_remember memory. Omit conversation_id for the current conversation; name another own conversation explicitly to recall its notes. Never save secrets.',
    parameters: {
      action: { type: 'string', required: true, enum: ['read', 'save', 'delete'], description: 'Read notes, save a fact, or delete a note by ID.' },
      conversation_id: { type: 'string', description: 'An own conversation ID; defaults to the current one.' },
      text: { type: 'string', description: 'One short fact for save.' },
      id: { type: 'string', description: 'Existing note ID to update or delete.' },
    }, output,
    async execute(args, exec) {
      if (!exec.agent?.id) throw fail('Only a Bot conversation may use conversation memory.')
      if (!['read', 'save', 'delete'].includes(args.action)) throw fail('Unknown conversation notes action.')
      const body = { conversationId: args.conversation_id, text: args.text, id: args.id }
      const options = { callerSessionId: exec.agent?.id }
      if (args.action === 'read') return JSON.stringify(await readConversationMemory(body, options))
      return JSON.stringify(await writeConversationMemory({ ...body, ...(args.action === 'delete' ? { remove: true } : {}) }, options))
    },
  }))
  Object.assign(rt, { conversationMemoryEndpoint, conversationMemoryTool, readConversationMemory, writeConversationMemory, conversationNotesForSession })
}
