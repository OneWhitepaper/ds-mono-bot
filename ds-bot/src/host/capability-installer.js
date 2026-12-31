import { randomUUID } from 'node:crypto'
import { installInputFingerprint, parseInstallInput, selectMcpServer } from './capability-install-input.js'
import { prepareSkill } from './capability-install-skills.js'
import { createInstalledStore, installedId, installError, MAX_INSTALLED } from './capability-installed-store.js'
import { createInstalledRuntime, createInstallTargets, raceSignal, sameTarget, targetApplies } from './capability-installed-runtime.js'
import { createInstallGrants } from './capability-install-grants.js'
import { capabilityInstallReview } from './capability-install-review.js'

const PLAN_TTL = 10 * 60_000
const INTENT_TTL = 60_000
const MAX_PLANS = 64
const SHARED = { kind: 'shared' }
const choices = new Set(['review', 'choose-skill', 'waiting-credentials', 'waiting-approval'])
const reads = new Set(['list', 'status'])
const code = (error, key) => error?.code === `bot/${key}`
const missing = () => installError('not-found', 'This installation or conversation is unavailable.')
const stale = () => installError('stale', 'The installation changed or expired. Review the source again.')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const scopeLabel = (kind, target) => kind === 'plugin' ? 'DSH profile (all sessions)'
  : target.kind === 'shared' ? 'Shared by Bots and Agent' : target.kind === 'bot' ? 'This Bot' : 'This Agent working folder'
const targetKey = (kind, name, target) => JSON.stringify([kind, name, target.kind, target.key])
const ignore = fn => Promise.resolve().then(fn).catch(() => {})
const SCRIPTS_DISABLED = 'Package install scripts are disabled for MCP runners.'
const UNPINNED = 'The MCP runner package version is not pinned.'
const exactNpm = /@\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i
const withVersionNote = (message, spec) => [message, spec && !exactNpm.test(spec) ? UNPINNED : undefined].filter(Boolean).join(' ')


export function createCapabilityInstaller(rt, options = {}) {
  const store = createInstalledStore(rt.home)
  const targets = createInstallTargets(rt)
  const runtime = createInstalledRuntime(rt, store, targets, options)
  const prepare = options.prepareSkill ?? prepareSkill
  const plans = new Map()
  const intents = createInstallGrants()
  const resolving = new Map()
  const off = []
  let disposed = false
  let mutations = Promise.resolve()
  let nextRevision = 0
  let feedRevision = 0
  const runId = randomUUID()
  const revision = () => `${runId}:${feedRevision}`

  const safe = (value, size = 1024) => String(rt.redactSecrets?.(String(value ?? '')) ?? value ?? '').slice(0, size)
  const canWrite = () => {
    if (disposed) throw missing()
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw installError('read-only', safe(reason, 500))
  }
  const localOnly = meta => { if (meta?.local !== true || meta.remote === true || meta.model === true) throw installError('refused', 'Installation changes require a locally authenticated user.') }
  const notify = plan => {
    feedRevision += 1
    if (plan.sessionId) rt.publishLocalFeed?.('capability-install', { sessionId: plan.sessionId })
  }
  const status = (plan, fields) => {
    Object.assign(plan, fields)
    if (fields.stage === 'done') plan.finishedAt ??= Date.now()
    notify(plan)
  }
  const parse = (input, kind) => {
    try { return parseInstallInput(input, { kind }) }
    catch (error) {
      if (error?.code === 'invalid') throw installError('invalid', safe(error.message, 500))
      throw installError('invalid', 'Enter a supported capability source.')
    }
  }
  const passiveAgent = id => runtime.current(id)
  function passiveTarget(id) {
    const owner = targets.ownerOf(id)
    if (!owner) return
    const current = passiveAgent(id)
    return current ? targets.targetOf(current, id) : owner.kind === 'bot' ? owner : undefined
  }
  async function conversation(id, signal) {
    if (!targets.ownerOf(id)) throw missing()
    let agent
    try { agent = passiveAgent(id) ?? await raceSignal(rt.resolveAgent?.(id), signal) }
    catch { signal?.throwIfAborted(); throw missing() }
    signal?.throwIfAborted()
    const target = targets.targetOf(agent, id)
    if (!target) throw missing()
    return { target, agent }
  }
  function checkReadable(id, model = false) {
    if (id === undefined && !model) return
    if (!targets.ownerOf(id)) throw missing()
    const live = passiveAgent(id)
    if (live && !targets.targetOf(live, id)) throw missing()
  }
  const cleanupStage = plan => {
    const cleanup = plan.skill?.cleanup
    plan.skill = undefined
    return ignore(() => cleanup?.())
  }
  async function prune() {
    const now = Date.now()
    intents.prune(now)
    for (const [id, plan] of plans) if (plan.expires <= now && plan.status !== 'installing') {
      plans.delete(id)
      await cleanupStage(plan)
    }
  }
  async function putPlan(plan, previous) {
    await prune()
    if (plans.size >= MAX_PLANS) {
      const oldest = [...plans.values()].find(value => value.status !== 'installing')
      if (!oldest) throw installError('refused', 'Wait for a capability installation to finish.')
      plans.delete(oldest.id)
      await cleanupStage(oldest)
    }
    const key = targetKey(plan.input.kind, plan.name, plan.target)
    if ([...plans.values()].some(newer => newer.ordinal > plan.ordinal && newer.sessionId === plan.sessionId
      && newer.scope === plan.scope && targetKey(newer.input.kind, newer.name, newer.target) === key)
      || (previous && (plans.get(previous.id) !== previous || previous.obsolete || previous.status !== 'choose-skill'))) throw stale()
    plans.set(plan.id, plan)
    const superseded = []
    for (const older of plans.values()) if (older !== plan && older.ordinal < plan.ordinal && choices.has(older.status)
      && older.sessionId === plan.sessionId && older.scope === plan.scope
      && (older === previous || targetKey(older.input.kind, older.name, older.target) === key)) {
      older.obsolete = true
      superseded.push(older)
    }
    return superseded
  }
  function view(plan, model = false) {
    const fields = { id: plan.id, kind: plan.input.kind, name: safe(plan.name), source: safe(plan.source, 2048),
      scope: plan.scope, scopeLabel: scopeLabel(plan.input.kind, plan.target), status: plan.status }
    for (const key of ['sessionId', 'revision', 'stage', 'message', 'installedId']) if (plan[key] !== undefined) fields[key] = safe(plan[key], key === 'message' ? 600 : 1024)
    if (plan.requirements?.length) fields.requirements = plan.requirements.map(({ name }) => ({ name: safe(name, 64) }))
    if (plan.candidates?.length) fields.candidates = plan.candidates.map(({ path, name, description }) => ({ path: safe(path), name: safe(name, 200), description: safe(description, 500) }))
    if (plan.tools) fields.tools = plan.tools.map(name => safe(name, 200))
    if (plan.pendingBuilds) fields.pendingBuilds = plan.pendingBuilds.map(name => safe(name, 240))
    if (!model && plan.buildApproval) fields.buildApproval = plan.buildApproval
    if (!model && plan.finishedAt !== undefined) fields.finishedAt = plan.finishedAt
    if (!model && plan.review) fields.review = plan.review.map(row => ({ label: safe(row.label), value: safe(row.value, 32_768) }))
    return fields
  }
  function planFor(body) {
    const id = body.planId ?? body.id
    const plan = plans.get(id)
    if (!plan || plan.sessionId !== body.sessionId) throw missing()
    if (plan.expires <= Date.now() && plan.status !== 'installing') throw stale()
    return plan
  }
  function constraints(plan, body) {
    if ((body.scope !== undefined && body.scope !== plan.scope) || (body.skillPath !== undefined && body.skillPath !== plan.selection)
      || (body.kind !== undefined && body.kind !== plan.input.kind)
      || (body.input !== undefined && installInputFingerprint(parse(body.input, body.kind)) !== plan.fingerprint)) throw stale()
  }
  async function resolve(body, signal, parsed) {
    if (body.scope !== undefined && !['current', 'shared'].includes(body.scope)) throw installError('invalid', 'Choose the current conversation or shared scope.')
    if (body.skillPath !== undefined && (typeof body.skillPath !== 'string' || body.skillPath.length > 1024)) throw installError('invalid', 'Choose a valid source item.')
    const current = body.sessionId === undefined ? undefined : await conversation(body.sessionId, signal)
    const scope = body.scope ?? (current ? 'current' : 'shared')
    if (!current && scope === 'current') throw missing()
    const previous = body.planId === undefined ? undefined : planFor(body)
    if (previous && (previous.obsolete || previous.status !== 'choose-skill' || previous.scope !== scope || !sameTarget(previous.foreground, current?.target)
      || !previous.candidates?.some(row => row.path === body.skillPath))) throw stale()
    const input = parsed ?? (body.input === undefined && previous ? previous.input : parse(body.input, body.kind))
    if (previous && installInputFingerprint(input) !== previous.fingerprint) throw stale()
    const target = input.kind === 'plugin' || scope === 'shared' ? SHARED : current.target
    const plan = {
      id: randomUUID(), input, scope, target, foreground: current?.target, sessionId: body.sessionId,
      fingerprint: installInputFingerprint(input), source: input.source, name: input.name ?? 'Skill', selection: body.skillPath,
      expires: Date.now() + PLAN_TTL, abort: new AbortController(), ordinal: ++nextRevision,
    }
    const active = AbortSignal.any([plan.abort.signal, AbortSignal.timeout(options.resolveTimeoutMs ?? 50_000), ...(signal ? [signal] : [])])
    resolving.set(plan.id, plan.abort)
    try {
      if (input.kind === 'skill') {
        const work = await prepare(previous?.pinned ?? input, { root: store.staging, skillPath: body.skillPath, signal: active })
        if (work.candidates) { plan.pinned = work.source; plan.candidates = work.candidates; plan.revision = work.source?.revision }
        else {
          plan.skill = work
          plan.name = work.name
          plan.revision = work.revision
          plan.description = work.description
          plan.repository = work.source?.repository ?? input.repository
          plan.skillPath = work.skillPath ?? body.skillPath ?? input.path ?? '.'
          if (plan.repository && /^[a-f0-9]{40}$/.test(work.revision)) {
            const path = plan.skillPath === '.' ? '' : `/${plan.skillPath.split('/').map(encodeURIComponent).join('/')}`
            plan.source = `${plan.repository}/tree/${work.revision}${path}`
          }
        }
      } else if (input.kind === 'mcp') {
        if (input.candidates && body.skillPath === undefined) plan.candidates = input.candidates
        else {
          const pick = input.candidates ? selectMcpServer(input, body.skillPath) : input
          if (!input.candidates && body.skillPath !== undefined) throw stale()
          plan.name = pick.name
          plan.source = pick.source
          plan.config = pick.config
          plan.review = capabilityInstallReview(pick, { redact: value => rt.redactSecrets?.(value) ?? value })
          plan.requirements = pick.requirements
          plan.spec = pick.spec
          if (pick.spec) plan.message = withVersionNote(SCRIPTS_DISABLED, pick.spec)
        }
      } else if (body.skillPath !== undefined) throw stale()
      plan.status = plan.candidates ? 'choose-skill' : plan.requirements?.length ? 'waiting-credentials' : 'review'
      active.throwIfAborted()
      canWrite()
      if (current && !sameTarget(current.target, targets.targetOf(current.agent, body.sessionId))) throw stale()
      if (previous && (plans.get(previous.id) !== previous || previous.obsolete || previous.status !== 'choose-skill')) throw stale()
      const superseded = await putPlan(plan, previous)
      await Promise.all(superseded.map(cleanupStage))
      notify(plan)
      return plan
    } catch (error) {
      await cleanupStage(plan)
      if (active.aborted) throw installError('cancelled', 'Capability resolution was cancelled or took too long.')
      if (error?.code === 'invalid') throw installError('invalid', safe(error.message, 500))
      if (String(error?.code).startsWith('bot/')) throw error
      throw installError('refused', 'The capability source could not be prepared.')
    } finally { resolving.delete(plan.id) }
  }
  function secretFields(plan, credentials) {
    const requirements = (plan.requirements ?? []).map(({ name }) => name)
    if (credentials === undefined) return requirements.length ? undefined : {}
    if (!object(credentials) || Object.keys(credentials).some(name => !requirements.includes(name))) throw installError('invalid', 'Supply only the credentials requested by this plan.')
    const values = {}
    for (const name of requirements) {
      const value = credentials[name]
      if (value === undefined || value === '') return
      if (typeof value !== 'string' || value.length > 8192 || ['\r', '\n', '\0'].some(char => value.includes(char)) || !value.trim()) throw installError('invalid', 'Enter a valid credential value in the secure field.')
      values[name] = value
    }
    return values
  }
  function mutate(work) {
    const result = mutations.then(work)
    mutations = result.catch(() => {})
    return result
  }
  async function release(item) {
    if (item.kind === 'skill') await ignore(() => store.removeSkill(item.id))
    for (const name of Object.values(item.secrets ?? {})) await ignore(() => rt.secretEndpoint?.('secret-delete', { name }))
  }
  async function applyBundle(plan, entry, approval, job) {
    if (typeof rt.engineEndpoint !== 'function') throw installError('refused', 'Plugin installation is unavailable on this host.')
    const output = await rt.engineEndpoint('plugins-install', { spec: plan.input.spec, enabled: true, ...(approval ? { buildApproval: approval } : {}) }, job, { local: true, remote: false })
    if (Array.isArray(output?.pendingBuilds) && output.pendingBuilds.length > 0 && typeof output.buildApproval === 'string') {
      plan.expires = Date.now() + PLAN_TTL
      status(plan, { status: 'waiting-approval', stage: 'approval', buildApproval: output.buildApproval, pendingBuilds: output.pendingBuilds.slice(0, 64), message: 'Review the package install scripts to continue.' })
      return
    }
    if (output?.application === 'cancelled') { status(plan, { status: 'cancelled', stage: 'done', message: 'Plugin installation was cancelled.' }); return }
    if (!['applied', 'restart-required'].includes(output?.application) || typeof output.bundle !== 'string') throw new Error('Engine rejected the package.')
    entry.bundle = output.bundle
    entry.revision = typeof output.version === 'string' ? safe(output.version, 128) : undefined
    entry.status = output.application === 'restart-required' ? 'restart-required' : 'installed'
    return entry
  }
  async function run(plan, current, values, approval) {
    const job = AbortSignal.any([plan.abort.signal, AbortSignal.timeout(options.jobTimeoutMs ?? 90_000)])
    const { kind, spec } = plan.input
    const entry = { id: installedId(), kind, name: plan.name, source: plan.source, target: plan.target }
    const key = targetKey(entry.kind, entry.name, entry.target)
    const trials = []
    let verifier = current?.agent
    let saved = false
    try {
      job.throwIfAborted()
      canWrite()
      if (current && !sameTarget(plan.foreground, targets.targetOf(current.agent, plan.sessionId))) throw stale()
      const installed = await store.load()
      const previous = installed.find(item => targetKey(item.kind, item.name, item.target) === key)
      if (!previous && installed.length >= MAX_INSTALLED) throw installError('refused', 'Remove an installed capability before adding another.')
      const next = [...installed.filter(item => item !== previous), entry]
      if (kind === 'skill') {
        if (!plan.skill) throw stale()
        status(plan, { stage: 'files' })
        Object.assign(entry, { description: plan.description, revision: plan.revision, digest: plan.skill.digest, fileCount: plan.skill.fileCount, repository: plan.repository, skillPath: plan.skillPath })
        await store.publishSkill(plan.skill.directory, entry.id)
        if (typeof await store.readSkill(entry.id) !== 'string') throw new Error('Skill content could not be read.')
      } else if (kind === 'mcp') {
        entry.config = plan.config
        entry.spec = plan.spec
        entry.secrets = {}
        if (Object.keys(values).length) status(plan, { stage: 'credentials' })
        for (const [index, [name, value]] of Object.entries(values).entries()) {
          job.throwIfAborted()
          const key = `MI_${entry.id.slice('installed:'.length).replaceAll('-', '').toUpperCase()}_${index}`
          entry.secrets[name] = key
          await rt.secretEndpoint('secret-set', { name: key, value, purpose: `Installed MCP: ${safe(entry.name, 180)}`, scope: [] })
        }
      } else {
        status(plan, { stage: 'package' })
        entry.spec = spec
        // The public plugin endpoint has no cancellation handle after submission.
        plan.committing = true
        if (!await applyBundle(plan, entry, approval, job)) return
      }
      if (kind !== 'plugin') {
        const agents = runtime.selectedAgents(entry, next, verifier)
        const primary = agents.includes(verifier) ? verifier : agents[0]
        verifier ??= primary
        if (kind === 'mcp' && primary) status(plan, { stage: 'connecting' })
        if (previous) {
          if (!agents.length) throw new Error('Replacement could not be verified in any affected conversation.')
          const verified = new Set()
          let batch = agents
          while (batch.length) {
            const results = await Promise.allSettled(batch.map(async agent => {
              job.throwIfAborted()
              if (kind === 'skill') await runtime.verifySkill(agent, entry, next, job)
              else {
                const trial = await runtime.prepareMcp(agent, entry, job)
                trials.push(trial)
                if (!trial.tools.length) throw new Error('Replacement tools could not be verified.')
              }
              verified.add(agent)
            }))
            const failure = results.find(result => result.status === 'rejected')
            if (failure) throw failure.reason
            batch = runtime.selectedAgents(entry, next, current?.agent).filter(agent => !verified.has(agent))
          }
        } else if (kind === 'mcp' && primary) trials.push(await runtime.prepareMcp(primary, entry, job))
        job.throwIfAborted()
        canWrite()
        if (current && !sameTarget(plan.foreground, targets.targetOf(current.agent, plan.sessionId))) throw stale()
        plan.committing = true
      }
      status(plan, { stage: 'saving' })
      await store.save(next)
      saved = true
      for (const trial of trials) trial.commit()
      runtime.invalidate()
      await runtime.reconcileLive(verifier)
      const observed = runtime.status(entry.id, verifier?.session.id)
      if (previous) await release(previous)
      status(plan, { installedId: entry.id, revision: entry.revision, stage: 'done', status: observed?.status ?? entry.status ?? 'installed', tools: observed?.tools,
        message: withVersionNote(observed?.message ?? (entry.status === 'restart-required' ? 'Restart DSH to finish enabling this plugin.' : 'Saved. Session availability is not confirmed.'), plan.spec) })
    } catch (error) {
      if (!saved) {
        await Promise.all(trials.map(trial => trial.discard()))
        await release(entry)
      }
      if (saved) status(plan, { installedId: entry.id, status: 'installed', stage: 'done', message: 'Saved. Session availability is not confirmed.' })
      else if (plan.abort.signal.aborted) status(plan, { status: 'cancelled', stage: 'done', message: 'Installation cancelled.' })
      else status(plan, { status: 'failed', stage: 'done', message: code(error, 'stale') ? 'The conversation changed. Review the source again.'
        : kind === 'mcp' ? 'The MCP server could not be installed. Check the server source and credentials.'
          : kind === 'plugin' ? 'DSH could not install this plugin package.' : 'The skill could not be installed.' })
    } finally {
      await cleanupStage(plan)
      plan.committing = false
    }
  }
  async function apply(body, signal, trustedPlan) {
    canWrite()
    const plan = trustedPlan ?? planFor(body)
    constraints(plan, body)
    if (plan.obsolete) throw stale()
    const current = plan.sessionId === undefined ? undefined : await conversation(plan.sessionId, signal)
    signal?.throwIfAborted()
    if (plans.get(plan.id) !== plan || plan.obsolete || (plan.expires <= Date.now() && plan.status !== 'installing')
      || !sameTarget(plan.foreground, current?.target)) throw stale()
    canWrite()
    if (plan.status === 'installing' || !choices.has(plan.status)) return view(plan)
    if (plan.status === 'choose-skill') throw installError('invalid', 'Select one item from the reviewed source.')
    const approval = body.buildApproval
    if ((approval !== undefined || plan.status === 'waiting-approval') && (typeof approval !== 'string' || approval !== plan.buildApproval)) throw stale()
    const values = secretFields(plan, body.credentials)
    if (!values) {
      status(plan, { status: 'waiting-credentials', stage: 'credentials', message: 'Enter the credentials in the secure fields to continue.' })
      return view(plan)
    }
    status(plan, { status: 'installing', stage: 'queued', buildApproval: undefined, pendingBuilds: undefined, message: undefined })
    void mutate(() => run(plan, current, values, approval))
    return view(plan)
  }
  async function row(entry, sessionId) {
    const value = runtime.status(entry.id, sessionId)
    const message = withVersionNote(value?.message, entry.kind === 'mcp' ? entry.spec : undefined)
    return { id: entry.id, sourceId: entry.id, kind: entry.kind, name: safe(entry.name, 256), description: safe(entry.description, 500),
      owner: 'installed', origin: 'user', source: safe(entry.source, 2048), scope: entry.target.kind === 'shared' ? 'shared' : 'current',
      scopeLabel: scopeLabel(entry.kind, entry.target), status: value?.status ?? entry.status ?? 'installed',
      ...(entry.revision !== undefined ? { revision: safe(entry.revision, 128) } : {}), ...(value?.tools !== undefined ? { tools: value.tools.map(name => safe(name, 200)) } : {}),
      ...(message ? { message, reason: message } : {}), editable: false, removable: entry.kind !== 'plugin' && rt.readOnly?.() === undefined }
  }
  async function visibleEntries(sessionId, signal) {
    await rt.load?.()
    signal?.throwIfAborted()
    checkReadable(sessionId)
    const target = passiveTarget(sessionId)
    return (await store.load()).filter(entry => sessionId === undefined || targetApplies(entry, target) || (entry.target.kind === 'shared' && targets.ownerOf(sessionId) !== undefined))
  }
  async function rows(sessionId, signal) {
    return Promise.all((await visibleEntries(sessionId, signal)).map(entry => row(entry, sessionId)))
  }
  async function read(id, sessionId, signal) {
    const entry = (await visibleEntries(sessionId, signal)).find(entry => entry.id === id)
    if (!entry) throw missing()
    const detail = await row(entry, sessionId)
    if (entry.kind === 'skill') {
      const content = await store.readSkill(entry.id).catch(() => undefined)
      if (content === undefined) throw missing()
      detail.content = safe(content, 256 * 1024)
    }
    return detail
  }
  async function remove(body, signal) {
    canWrite()
    const current = body.sessionId === undefined ? undefined : await conversation(body.sessionId, signal)
    return mutate(async () => {
      canWrite()
      signal?.throwIfAborted()
      if (current && !sameTarget(current.target, targets.targetOf(current.agent, body.sessionId))) throw stale()
      const entries = await store.load()
      const entry = entries.find(item => item.id === body.id && (!current || targetApplies(item, current.target)))
      if (!entry) throw missing()
      if (entry.kind === 'plugin') throw installError('refused', 'Manage this profile-wide package in DSH Plugins.')
      await store.save(entries.filter(item => item !== entry))
      runtime.invalidate()
      await runtime.reconcileLive()
      await release(entry)
      notify(body)
      return { ok: true, id: entry.id }
    })
  }
  function cancelled(plan) {
    if (plan.committing) throw installError('refused', 'This installation has entered a step that cannot be cancelled.')
    if (choices.has(plan.status) || plan.status === 'installing') {
      plan.abort.abort()
      status(plan, { status: 'cancelled', stage: 'done', buildApproval: undefined, pendingBuilds: undefined, message: 'Installation cancelled.' })
      void cleanupStage(plan)
    }
    return view(plan)
  }
  async function endpoint(action, body = {}, signal, meta = {}) {
    if (meta.remote === true || (meta.local !== true && !(meta.model === true && reads.has(action)))) throw installError('refused', 'Capability installation is available on this computer only.')
    if (!object(body)) throw installError('invalid', 'Enter a valid installation request.')
    await rt.load?.()
    signal?.throwIfAborted()
    if (reads.has(action)) {
      checkReadable(body.sessionId, meta.model === true)
      if (action === 'status') return view(planFor(body), meta.model)
      const now = Date.now()
      return { operations: [...plans.values()].filter(plan => plan.sessionId === body.sessionId && !plan.obsolete && (plan.status === 'installing' || plan.expires > now)).reverse().map(plan => view(plan, meta.model)), installed: await rows(body.sessionId, signal) }
    }
    localOnly(meta)
    canWrite()
    if (action === 'resolve') return view(await resolve(body, signal))
    if (action === 'apply') return apply(body, signal)
    if (action === 'cancel') return cancelled(planFor(body))
    if (action === 'remove') return remove(body, signal)
    throw installError('invalid', 'Unknown capability installation operation.')
  }
  const clearIntent = sessionId => { intents.clear(sessionId) }
  async function captureIntent(sessionId, input, meta, signal) {
    localOnly(meta)
    clearIntent(sessionId)
    await rt.load?.()
    canWrite()
    const parsed = parse(input, meta.kind)
    if (parsed.kind === 'plugin' || parsed.candidates?.length) return () => {}
    const { target } = await conversation(sessionId, signal)
    return intents.capture(sessionId, { requestId: meta.requestId, fingerprint: installInputFingerprint(parsed), target, expires: Date.now() + INTENT_TTL })
  }
  async function request(body, signal, execution) {
    await rt.load?.()
    canWrite()
    if (!body?.sessionId || (body.scope !== undefined && body.scope !== 'current')) throw missing()
    const parsed = parse(body.input, body.kind)
    const plan = await resolve({ sessionId: body.sessionId, input: body.input, scope: 'current' }, signal, parsed)
    if (parsed.kind !== 'plugin' && intents.consume(body.sessionId, { fingerprint: plan.fingerprint, target: plan.foreground }, execution)) {
      if (plan.status === 'review') {
        await apply({ sessionId: body.sessionId }, signal, plan)
        return view(plan, true)
      }
    }
    return view(plan, true)
  }
  async function ensure(agentOrId, signal) {
    if (disposed) return
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId?.session?.id
    await rt.load?.()
    await ignore(async () => {
      // Ordinary sends must not load an Agent just to discover an empty catalog.
      if (typeof agentOrId === 'string' && !passiveAgent(id) && !(await store.load()).some(item => item.kind !== 'plugin')) return
      const agent = typeof agentOrId === 'string' ? (targets.ownerOf(id) ? (await conversation(id, signal).catch(() => undefined))?.agent : undefined) : agentOrId
      if (agent) await runtime.ensure(agent, signal)
    })
  }
  async function dispose() {
    if (disposed) return
    disposed = true
    for (const listener of off) listener?.()
    for (const abort of resolving.values()) abort.abort()
    for (const plan of plans.values()) plan.abort.abort()
    intents.clear()
    await runtime.dispose()
    await Promise.all([...plans.values()].map(cleanupStage))
    plans.clear()
  }
  if (options.hooks) {
    off.push(rt.ctx.on?.('agent/created', ({ agent }) => ensure(agent)))
    off.push(rt.ctx.on?.('agent/disposed', ({ agent }) => runtime.forget(agent)))
    off.push(rt.ctx.on?.('session/event', (session, event) => {
      intents.event(session.id, event)
      if (event.type === 'working-directory/change') {
        const agent = passiveAgent(session.id)
        if (agent) return ensure(agent).then(() => notify({ sessionId: session.id }))
      }
    }))
    off.push(rt.onSaved?.(() => { void runtime.reconcileLive() }))
    rt.ctx.effect?.(() => {
      void rt.load?.().then(() => runtime.reconcileLive()).catch(() => {})
      return dispose
    }, 'ds-bot: installed capabilities')
  }
  return { endpoint, request, ensure, rows, read, dispose, captureIntent, clearIntent, revision }
}

export function install(rt) {
  rt.capabilityInstaller = createCapabilityInstaller(rt, { hooks: true })
}
