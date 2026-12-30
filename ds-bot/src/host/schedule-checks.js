import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { conversationOf } from './threads.js'
import { redactDeep } from './secrets.js'
import { relativeWorkflowPath, workflowData, safeWorkflowText } from './workflows/data.js'

const prefix = 'sc_'
const maxSource = 24 * 1024
const maxState = 64 * 1024
const maxTimeout = 60_000
const deliveryRetryMs = 60_000
const noTools = []
const readTools = ['read', 'glob', 'grep']
const blockedKeys = new Set(['__proto__', 'constructor', 'prototype'])
const failure = (message, code = 'invalid') => Object.assign(new Error(message), { code: 'bot/' + code })
const stale = () => failure('The task just changed. Try again.', 'stale')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameTarget = (a, b) => a?.botId === b?.botId && a?.conversationId === b?.conversationId && a?.roomId === b?.roomId
const retryDuringRun = () => failure('Wait for this check to finish.', 'refused')

export const isCheckSchedule = id => typeof id === 'string' && id.startsWith(prefix)

export function interpretCheck(value, prompt, title) {
  if (value === null || value === undefined || value === false || value === '') return { outcome: 'noop' }
  if (typeof value === 'string') return value.trim() ? { outcome: 'triggered', prompt: value.trim() } : { outcome: 'noop' }
  if (value === true) return { outcome: 'triggered', prompt: prompt || title }
  if (object(value)) {
    const summary = typeof value.summary === 'string' ? value.summary.trim().slice(0, 600) : undefined
    if (value.wake === false) return { outcome: 'noop', summary }
    const next = typeof value.prompt === 'string' ? value.prompt.trim() : ''
    if (next || value.wake === true) return { outcome: 'triggered', prompt: next || prompt || title, summary }
  }
  throw failure('Return false, a prompt string, or an object with wake or prompt.')
}

export function runCheckWorker({ source, validateOnly, toolNames = noTools, info = {}, timeoutMs, signal, invoke }) {
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./schedule-check-worker.js', import.meta.url), {
    execArgv: ['--disable-warning=ExperimentalWarning'], env: {}, workerData: { source, validateOnly, toolNames, info, timeoutMs },
    resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
  })
  return new Promise((done, reject) => {
    const pending = new Set()
    const calls = new AbortController()
    let finisher
    let count = 0
    const finish = (value, error) => {
      if (finisher) return
      clearTimeout(deadline)
      signal?.removeEventListener('abort', cancel)
      calls.abort()
      finisher = Promise.allSettled([worker.terminate(), ...pending]).then(() => error === undefined ? done(value) : reject(error))
    }
    const cancel = () => finish(undefined, signal.reason)
    const deadline = setTimeout(() => finish(undefined, failure('The check timed out.')), timeoutMs)
    worker.on('message', (message) => {
      if (finisher) return
      if (message.done === true) {
        if (pending.size) return finish(undefined, failure('Await each check call before returning a result.'))
        return finish(message.value, message.error === undefined ? undefined : failure(message.error))
      }
      if (++count > 25 || pending.size >= 4 || typeof invoke !== 'function') {
        return finish(undefined, failure('The check exceeded its tool or state call limit.'))
      }
      const job = Promise.resolve().then(() => invoke(message.name, message.args, calls.signal))
        .then(value => send({ id: message.id, value }), error => send({ id: message.id, error: String(error.message).slice(0, 400) }))
      pending.add(job)
      function send(reply) {
        pending.delete(job)
        if (!finisher) worker.postMessage(reply)
      }
    })
    worker.on('error', error => finish(undefined, error))
    worker.on('exit', () => finish(undefined, failure('The check worker stopped.')))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
  })
}

function stateBinding(rt, data, name, args) {
  if (name === 'state.keys') return Object.keys(data)
  const input = args[0]
  const key = typeof input === 'string' ? input : input?.key
  if (typeof key !== 'string' || !key || key.length > 100 || blockedKeys.has(key)) throw failure('Give the check state a valid key.')
  if (name === 'state.get') return Object.hasOwn(data, key) ? data[key] : null
  if (name === 'state.delete') {
    const exists = Object.hasOwn(data, key)
    delete data[key]
    return exists
  }
  if (name !== 'state.set') throw failure('Unknown check state call.')
  const value = typeof input === 'string' ? args[1] : input.value
  const next = workflowData(rt, { ...data, [key]: value ?? null }, { maxBytes: maxState })
  if (Object.keys(next).length > 64) throw failure('The check supports up to 64 state keys.')
  data[key] = next[key]
  return true
}

async function localArguments(rt, agent, name, args) {
  if (!object(args)) throw failure('Pass a JSON object to the check tool.')
  const pathKey = name === 'read' ? 'file_path' : 'path'
  const fields = {
    read: ['file_path', 'offset', 'limit'],
    glob: ['path', 'pattern'],
    grep: ['path', 'pattern', 'include'],
  }
  if (Object.keys(args).some(key => !fields[name].includes(key))) throw failure('An unsupported check tool argument was supplied.')
  const cwd = rt.sessionFolder?.(agent.session) ?? agent.session.header?.cwd
  const path = args[pathKey] ?? (name === 'read' ? undefined : '.')
  const permitted = relativeWorkflowPath(cwd, path, { allowRoot: name !== 'read' })
  if (permitted === undefined || path.includes(':')) throw failure('Checks can read files inside the target workspace.')
  const root = await realpath(cwd)
  const candidate = resolve(root, permitted)
  const actual = await realpath(candidate)
  if (relativeWorkflowPath(root, actual, { allowRoot: name !== 'read', capture: true }) === undefined) {
    throw failure('Checks can read files inside the target workspace.')
  }
  return { ...workflowData(rt, args, { maxBytes: 12_288 }), [pathKey]: actual }
}

async function getTiming() {
  return import('@deepseek-ai/dsh-schedule')
}

export function installCheckSchedules(rt, { enabled, timingOf, targetOf, roomRunner }) {
  const { ctx, state } = rt
  let timer
  let disposed = false
  let driving = false
  let writes = Promise.resolve()
  const running = new Map()
  const tasks = () => Array.isArray(state.checkSchedules) ? state.checkSchedules : []
  const get = id => tasks().find(task => task.id === id)
  const ownerOf = target => target.roomId ? rt.roomOf(target.roomId) : rt.botOf(target.botId)
  const place = target => {
    const owner = ownerOf(target)
    if (!owner) return undefined
    if (target.roomId) {
      if (rt.deletingRooms?.has(target.roomId)) return undefined
      const sessionId = rt.sessionOfRoom(owner)
      return { sessionId, runnerId: roomRunner(owner), roomId: target.roomId }
    }
    const sessionId = rt.chatOf(target.botId, target.conversationId)
    if (!sessionId || conversationOf(owner, target.conversationId)?.archived) return undefined
    return { sessionId, runnerId: sessionId, botId: target.botId }
  }
  const locked = () => !disposed && rt.teamWriteAccess?.() === 'locked' && rt.readOnly?.() === undefined
  const vaultLocked = target => target.roomId && rt.groupVaultUnavailable?.()
  const assertVault = (target) => {
    if (vaultLocked(target)) throw failure('Unlock the group vault before running this check.', 'vault-locked')
  }
  const redact = (sessionId, value) => rt.redactGroupVault?.(sessionId, value, { storage: true }) ?? value
  const lease = () => {
    if (!locked()) throw failure('Scheduled checks require a writable MoMo host.', 'read-only')
    return rt.teamWriteLease()
  }
  const mutate = (id, fn) => {
    const ticket = lease()
    const run = writes.then(async () => {
      rt.assertTeamWriteLease(ticket)
      let list
      let next
      await rt.save({
        required: true, lease: ticket,
        stage: () => {
          if (disposed) throw failure('Scheduled checks are unavailable.')
          const before = state.checkSchedules
          const current = tasks()
          next = fn(current.find(task => task.id === id), current)
          list = next === undefined ? current.filter(task => task.id !== id)
            : current.some(task => task.id === id) ? current.map(task => task.id === id ? next : task) : [...current, next]
          state.checkSchedules = list
          return () => { state.checkSchedules = before }
        },
        commit: () => { state.checkSchedules = list },
      })
      return next
    })
    writes = run.catch(() => {})
    return run
  }

  async function buildTiming(id, title, prompt, when) {
    const { createAtScheduleRecord, createDailyScheduleRecord, createEveryScheduleRecord, createWeeklyScheduleRecord } = await getTiming()
    const timing = timingOf(when)
    const now = Date.now()
    switch (timing.kind) {
      case 'at': return createAtScheduleRecord(id, prompt, timing.at, now, title)
      case 'every': return createEveryScheduleRecord(id, prompt, timing.every_seconds, now, title)
      case 'daily': return createDailyScheduleRecord(id, prompt, timing.daily, now, title)
      case 'weekly': return createWeeklyScheduleRecord(id, prompt, timing.weekly, now, title)
      default: throw failure('Pick when it runs')
    }
  }

  async function config(id, target, body, signal) {
    const destination = place(target)
    if (!destination?.runnerId) throw failure('The check target is unavailable.')
    await rt.loadSecrets?.()
    assertVault(target)
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const script = typeof body.script === 'string' ? body.script.trim() : ''
    const timeoutMs = body.timeoutMs ?? 15_000
    if (!title || title.length > 120) throw failure('Give the task a name of 120 characters or less.')
    if (!script || Buffer.byteLength(script) > maxSource) throw failure('Enter a check script of 24 KiB or less.')
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > maxTimeout) throw failure('The check timeout must be 1 to 60 seconds.')
    const fields = { title, prompt, script }
    if (redact(destination.runnerId, fields) !== fields) throw failure('Remove group vault information from this check.')
    workflowData(rt, fields, { maxBytes: 32_768 })
    const when = body.when
    const record = await buildTiming(id, title, prompt || title, when)
    await runCheckWorker({ source: script, validateOnly: true, timeoutMs: 5000, signal })
    return { title, prompt, script, timeoutMs, when: structuredClone(when), record, target }
  }

  const local = (meta) => {
    if (meta?.remote || meta?.localUI !== true) throw failure('Scheduled check scripts are available on this computer only.', 'refused')
    if (!enabled()) throw failure('Automation tasks are off in DSH')
    lease()
  }
  const publicTask = (task, remote = false) => {
    const destination = place(task.target)
    if (!destination?.sessionId) return undefined
    const { record, updatedAt, status, title, prompt, script, when, timeoutMs, checks, wakes, lastOutcome, lastError, lastSummary } = task
    const data = {
      ...record, ...task.target, sessionId: destination.sessionId, scriptCheck: true, status, updatedAt,
      state: status === 'active' ? Date.parse(record.scheduledAt) <= Date.now() ? 'overdue' : 'scheduled'
        : status === 'paused' ? 'paused' : 'finished',
      checks, wakes, lastOutcome,
      ...(!remote && !vaultLocked(task.target) ? { when, timeoutMs } : {}),
    }
    const text = { title, prompt, ...(!remote && !vaultLocked(task.target) ? { script, lastError, lastSummary } : {}) }
    return { ...data, ...(rt.redactGroupVault?.(destination.sessionId, text) ?? text) }
  }

  async function execute(task, signal) {
    const target = place(task.target)
    if (!target?.runnerId) throw failure('The check target is unavailable.')
    await rt.loadSecrets?.()
    assertVault(target)
    return rt.withSessionLease(target.runnerId, async () => {
      const agent = await rt.resolveAgent(target.runnerId)
      assertVault(target)
      if (agent?.session?.id !== target.runnerId || place(task.target)?.runnerId !== target.runnerId) throw stale()
      const tools = agent.ctx?.get?.('tools') ?? ctx.get?.('tools')
      const available = (name, scope) => {
        if (!readTools.includes(name) || rt.hiddenToolsFor?.(target.runnerId)?.has(name)) return undefined
        return tools?.get?.(name, scope) ?? tools?.getRegistration?.(name, scope)
      }
      const pipeline = new ToolExecutionPipeline(ctx, { get: available })
      const data = Object.assign(Object.create(null), redact(target.runnerId, task.data))
      const rootCallId = 'schedule-check:' + randomUUID()
      let call = 0
      const allowQuiet = ctx.on('tools/pre-execute', async (exec, next) => {
        const decision = await next()
        if (exec.callId?.startsWith(rootCallId) && decision?.kind === 'ask') {
          return { kind: 'deny', reason: 'This check tool requires approval. Run the tool in a chat first.' }
        }
        return decision
      }, { prepend: true })
      const toolNames = readTools.filter(name => available(name, agent) !== undefined)
      const info = { id: task.id, title: task.title, targetKind: task.target.roomId ? 'room' : 'bot', checkCount: task.checks, triggerCount: task.wakes }
      try {
        const value = await runCheckWorker({
          source: task.script, info, timeoutMs: task.timeoutMs, signal, toolNames,
          invoke: async (name, args, toolSignal) => {
            assertVault(target)
            args = redact(target.runnerId, args)
            if (name.startsWith('state.')) return stateBinding(rt, data, name, args)
            if (!toolNames.includes(name)) throw failure('This check tool is unavailable.')
            const clean = await localArguments(rt, agent, name, args[0])
            const result = await executeToolBatch({
              agent, signal: toolSignal, calls: [{ type: 'tool-call', id: rootCallId + ':' + ++call, name, arguments: JSON.stringify(clean) }],
            }, pipeline)
            const output = result.results[0]?.result
            if (!output || output.isError) throw failure(safeWorkflowText(rt, output?.error?.message || 'The check tool failed.'))
            assertVault(target)
            return workflowData(rt, redact(target.runnerId, output.value ?? output.content), { rejectSecrets: false, redact: true, maxBytes: 32_768 })
          },
        })
        assertVault(target)
        return { ...interpretCheck(workflowData(rt, redact(target.runnerId, value), { maxBytes: 16_384 }), task.prompt, task.title), data }
      } finally { allowQuiet?.() }
    })
  }

  async function deliver(task, signal) {
    const { sessionId, occurrenceAt, prompt, key } = task.pending
    if (place(task.target)?.sessionId !== sessionId) throw failure('The chat changed before this check could be delivered.', 'stale')
    const { renderReminderFraming } = await getTiming()
    const message = createUserMessage({
      content: [{ type: 'text', text: renderReminderFraming({ ...task.record, scheduledAt: occurrenceAt, prompt: redact(sessionId, prompt) }) }],
      source: { kind: 'schedule' },
    })
    return rt.withSessionLease(sessionId, async () => {
      const agent = await rt.resolveAgent(sessionId)
      signal.throwIfAborted()
      lease()
      assertVault(task.target)
      if (agent?.session?.id !== sessionId || place(task.target)?.sessionId !== sessionId) throw stale()
      agent.followup(message, { idempotencyKey: key })
      await ctx.get('sessions').flush(agent.session)
    })
  }

  async function run(id, { timed = false, signal } = {}) {
    const task = get(id)
    if (!task || !enabled()) throw failure('No such task')
    const ticket = lease()
    signal?.throwIfAborted()
    if (running.has(id)) throw retryDuringRun()
    const controller = new AbortController()
    running.set(id, controller)
    const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const check = () => { activeSignal.throwIfAborted(); rt.assertTeamWriteLease(ticket) }
    const patch = async (previous, changes) => {
      check()
      return mutate(id, current => {
        if (current !== previous) throw stale()
        return { ...current, ...changes, updatedAt: Math.max(current.updatedAt + 1, Date.now()) }
      })
    }
    try {
      let current = task
      if (!current.pending) {
        let result
        try { result = await execute(task, activeSignal) } catch (error) {
          check()
          if (error.code === 'bot/vault-locked') throw error
          result = { outcome: 'error', error: redact(place(task.target)?.runnerId, safeWorkflowText(rt, error.message, 600)) }
        }
        const now = Date.now()
        const due = timed || (task.status === 'active' && Date.parse(task.record.scheduledAt) <= now)
        const { isRecurringScheduleRecord, resolveRecurringOccurrence } = await getTiming()
        const next = due && isRecurringScheduleRecord(task.record) ? resolveRecurringOccurrence(task.record, now) : undefined
        const destination = place(task.target)
        const errors = result.outcome === 'error' ? (task.errors ?? 0) + 1 : 0
        const breaker = errors === 3
        const alarm = 'Scheduled check "' + task.title + '" paused after three consecutive errors.\n' + result.error
        const prompt = breaker ? alarm : result.prompt
        const occurrenceAt = next?.occurrenceAt ?? (due ? task.record.scheduledAt : new Date(now).toISOString())
        const pending = prompt && destination?.sessionId ? {
          sessionId: destination.sessionId, occurrenceAt, prompt, key: 'schedule-check:' + randomUUID(), data: result.data,
          retryAt: now, wake: !breaker,
        } : undefined
        current = await patch(task, {
          checks: task.checks + 1, errors, lastOutcome: result.outcome, lastError: result.error, lastSummary: result.summary,
          status: breaker || !destination ? 'paused' : due && !next?.nextScheduledAt ? 'ended' : task.status,
          record: next?.nextScheduledAt ? { ...task.record, scheduledAt: next.nextScheduledAt } : task.record,
          pending,
          ...(!pending && result.outcome !== 'error' && !prompt ? { data: result.data } : {}),
        })
      }
      if (!current.pending) return { outcome: current.lastOutcome, error: current.lastError, summary: current.lastSummary }
      try { await deliver(current, activeSignal) } catch (error) {
        check()
        const errorText = safeWorkflowText(rt, error.message, 600)
        const lostTarget = error?.code === 'bot/stale'
        await patch(current, {
          pending: lostTarget ? undefined : { ...current.pending, retryAt: Date.now() + deliveryRetryMs },
          ...(lostTarget ? { status: 'paused' } : {}),
          lastOutcome: 'error', lastError: errorText,
        })
        return { outcome: 'error', error: errorText }
      }
      const pending = current.pending
      const result = await patch(current, {
        pending: undefined,
        ...(pending.wake ? { data: pending.data, wakes: current.wakes + 1, lastOutcome: 'triggered', lastError: undefined } : {}),
      })
      return { outcome: result.lastOutcome, summary: result.lastSummary, error: result.lastError }
    } finally { running.delete(id); arm() }
  }

  function arm() {
    clearTimeout(timer)
    if (!locked() || !enabled() || driving) return
    const now = Date.now()
    const next = tasks().filter(task => !running.has(task.id) && (task.pending || task.status === 'active'))
      .reduce((first, task) => {
        const due = task.pending?.retryAt ?? Date.parse(task.record.scheduledAt)
        return Math.min(first, vaultLocked(task.target) ? Math.max(due, now + deliveryRetryMs) : due)
      }, Infinity)
    if (!Number.isFinite(next)) return
    timer = setTimeout(drive, Math.max(100, Math.min(2_147_483_647, next - now)))
    timer.unref?.()
  }
  async function drive() {
    if (driving || !locked() || !enabled()) return
    driving = true
    try {
      for (const task of tasks()) {
        if (!locked() || !enabled()) break
        if (running.has(task.id) || vaultLocked(task.target)) continue
        const due = task.pending?.retryAt ?? (task.status === 'active' ? Date.parse(task.record.scheduledAt) : Infinity)
        if (due <= Date.now()) await run(task.id, { timed: true }).catch(() => {})
      }
    } finally { driving = false; arm() }
  }

  async function save(target, body, expected, signal, approve) {
    const ticket = lease()
    const id = expected?.id ?? prefix + randomUUID()
    const values = await config(id, target, body, signal)
    await approve?.(values)
    signal?.throwIfAborted()
    rt.assertTeamWriteLease(ticket)
    if (running.has(id)) throw retryDuringRun()
    return mutate(id, (current, entries) => {
      signal?.throwIfAborted()
      if (running.has(id)) throw retryDuringRun()
      if (current !== expected) throw stale()
        if (current?.pending) throw failure('Retry the pending check delivery before editing this task.')
      if (entries.length >= 128 && !current) throw failure('The team can save up to 128 scheduled checks.')
      if (!place(values.target)?.runnerId) throw stale()
      assertVault(values.target)
      return {
        ...current, ...values, id, status: 'active', updatedAt: Math.max((current?.updatedAt ?? 0) + 1, Date.now()),
        checks: current?.checks ?? 0, wakes: current?.wakes ?? 0, errors: 0, pending: undefined,
        data: current?.script === values.script ? current.data : {},
      }
    })
  }

  async function change(id, action, expected) {
    const task = get(id)
    if (!task || task !== expected) throw stale()
    if (running.has(id)) throw retryDuringRun()
    const record = action === 'resume' ? await buildTiming(id, task.title, task.prompt || task.title, task.when) : task.record
    return mutate(id, current => {
      if (current !== task) throw stale()
      if (running.has(id)) throw retryDuringRun()
      if (action === 'remove') return undefined
      return { ...current, record, status: action === 'resume' ? 'active' : 'paused',
        errors: 0, updatedAt: Math.max(current.updatedAt + 1, Date.now()) }
    })
  }

  async function endpoint(op, body, meta) {
    available()
    local(meta)
    if (op === 'create') return publicTask(await save(targetOf(body), body, undefined, meta.signal))
    if (op === 'test') {
      const target = targetOf(body)
      const draft = await config('draft', target, { ...body, when: { kind: 'every', minutes: 1 } }, meta.signal)
      try {
        const result = await execute({ ...draft, id: 'draft', data: {}, checks: 0, wakes: 0 }, meta.signal)
        return { outcome: result.outcome, summary: result.summary }
      } catch (error) { return { outcome: 'error', error: safeWorkflowText(rt, error.message, 600) } }
    }
    const task = get(body.id)
    if (!task || place(task.target)?.sessionId !== body.sessionId) throw failure('No such task')
    if (op === 'run') return run(task.id, { signal: meta.signal })
    if (body.updatedAt !== task.updatedAt) throw stale()
    if (op === 'edit') return publicTask(await save(task.target, body, task, meta.signal))
    if (op === 'remove' || op === 'pause' || op === 'resume') return change(task.id, op, task)
    throw failure('Unknown scheduled check action.')
  }

  function caller(exec) {
    const sid = exec.agent?.session?.id
    if (!sid || rt.taskOwners?.has(sid)) return undefined
    const group = rt.groupOwners?.get(sid)
    if (group && roomRunner(rt.roomOf(group.roomId)) === sid) return { roomId: group.roomId }
    if (!rt.chatOwners?.has(sid)) return undefined
    return targetOf({ target: rt.chatOwners.get(sid), sessionId: sid })
  }

  function available() {
    if (!enabled()) throw failure('Automation tasks are off in DSH')
  }

  rt.teamTools.push(defineTool({
    name: 'momo_schedule_script',
    description: 'Manage a check script for your own chat. It runs without a model and wakes this chat only when it returns a prompt. Scripts can call read-only tools.read/glob/grep and state.get/set/delete/keys. Always obtain user approval before creating, editing, or running checks.',
    parameters: {
      action: { type: 'string', enum: ['create', 'list', 'edit', 'delete', 'run'], required: true },
      id: { type: 'string' },
      title: { type: 'string' },
      prompt: { type: 'string' },
      script: { type: 'string' },
      timeoutMs: { type: 'integer' },
      time: { type: 'string', description: 'HH:mm or HH:mm:ss for daily or weekly checks.' },
      timeZone: { type: 'string', description: 'IANA time zone, such as America/New_York.' },
      minutes: { type: 'integer', description: 'Repeat interval in whole minutes.' },
      at: { type: 'string', description: 'ISO date for a one-time check.' },
      weekdays: { type: 'array', items: { type: 'integer' }, description: 'ISO weekdays (Monday is 1).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      await rt.load?.()
      available()
      const target = caller(exec)
      if (!target) throw failure('This chat cannot manage scheduled checks.', 'refused')
      if (args.action === 'list') return JSON.stringify(tasks().filter(task => sameTarget(task.target, target)).map(task => publicTask(task, true)))
      const ticket = lease()
      const current = get(args.id)
      if (args.action !== 'create' && (!current || !sameTarget(current.target, target))) throw failure('No such task')
      const approve = async (values) => {
        const timing = JSON.stringify(values.when)
        const reason = 'Allow this scheduled check (' + args.action + ')?\n' + values.title
        const approval = await rt.requestActionApproval?.({
          agent: exec.agent, toolName: 'momo_schedule_script', callId: exec.callId, reason, signal: exec.signal,
        }, { kind: 'schedule-check', code: values.script, text: timing + '\n' + values.prompt })
        exec.signal?.throwIfAborted()
        rt.assertTeamWriteLease(ticket)
        if (approval !== 'allowed-once' || !sameTarget(caller(exec), target)) throw failure('The scheduled check was not approved.', 'refused')
      }
      if (args.action === 'run' || args.action === 'delete') {
        await approve(current)
        if (get(current.id) !== current) throw stale()
        if (args.action === 'run') return JSON.stringify(await run(current.id, { signal: exec.signal }))
        await change(current.id, 'remove', current)
        return JSON.stringify({ deleted: true })
      }
      if (args.action !== 'create' && args.action !== 'edit') throw failure('Unknown scheduled check action.')
      const when = args.at !== undefined ? { kind: 'at', at: args.at }
        : args.minutes !== undefined ? { kind: 'every', minutes: args.minutes }
          : args.time !== undefined ? { kind: args.weekdays === undefined ? 'daily' : 'weekly', time: args.time, timeZone: args.timeZone, weekdays: args.weekdays } : current?.when
      const task = await save(target, { ...current, ...args, when }, current, exec.signal, approve)
      return JSON.stringify(publicTask(task, true))
    },
  }))
  const unsubscribe = rt.onSaved?.(arm)
  const adopted = rt.onAdopted?.(arm)
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(timer)
    for (const controller of running.values()) controller.abort()
    unsubscribe?.()
    adopted?.()
  }, 'ds-bot: scheduled checks')
  return {
    arm, endpoint,
    // Older MoMo checks and upstream script tasks both use the sc_ prefix.
    hasTask: id => isCheckSchedule(id) && get(id) !== undefined,
    roomsMatching: mask => tasks().filter(task => task.target.roomId && redactDeep(task, mask) !== task).map(task => task.target.roomId),
    list: remote => tasks().map(task => publicTask(task, remote)).filter(Boolean),
    blocksArchive: target => tasks().some(task => sameTarget(task.target, target) && (task.status !== 'ended' || task.pending)),
  }
}
