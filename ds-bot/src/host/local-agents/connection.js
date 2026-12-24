import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { agentEnv, cleanEnv, launchOf, runProbeCommand } from './discover.js'
import { JsonRpcPeer } from './jsonrpc.js'
import { lineSplitter } from './lines.js'

const CLIENT = { name: 'ds-bot-connection-test', version: '1' }
const PROMPT = 'Reply with OK. This is a connectivity check. Do not use tools or access files.'
const ACP_READ_ONLY = ['plan', 'read-only', 'readonly']
const ACP_DISABLED_TOOL = 'momo_connection_probe_disabled'
const CODEX_DISABLED_FEATURES = ['hooks', 'codex_hooks', 'apps', 'plugins', 'shell_tool']
const TIMEOUT_MS = 35_000
const CLOSE_GRACE_MS = 8_000

const hasText = value => typeof value === 'string' && value.trim() !== ''
const jsonLine = value => `${JSON.stringify(value)}\n`

async function cleanupWorkspace(cwd, pendingClose) {
  const remove = () => rm(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 }).catch(() => {})
  if (pendingClose === undefined) return remove()
  // Windows can keep a probe's cwd locked while its asynchronous taskkill runs.
  // Keep cleanup attached to the child even if the request must return first.
  const cleaned = pendingClose.then(remove)
  const grace = new AbortController()
  try {
    await Promise.race([cleaned, delay(CLOSE_GRACE_MS, undefined, { signal: grace.signal, ref: false })])
  } finally {
    grace.abort()
  }
}

function errorStatus(error, fallback) {
  const upstream = error?.data?.error ?? error?.data
  const diagnostic = [error?.message ?? error, upstream?.code, upstream?.message].filter(hasText).join(' ')
  if (/\binvalid (?:custom )?(?:base |endpoint )?url\b/iu.test(diagnostic)) return 'endpoint'
  const status = error?.status ?? upstream?.status ?? error?.code
  if (status === 401
    || /\b(?:invalid[_ -]?(?:api[_ -]?key|token|credentials)|api[_ -]?key.{0,60}(?:missing|not set|not valid|invalid|not configured|expired)|missing (?:an? )?api[_ -]?key|unauthori[sz]ed|unauthenticated|authentication[_ -]?(?:failed|required|error)|not (?:logged|signed) in|log(?:in| in) required|token (?:has )?expired|HTTP\s*401\b)/iu.test(diagnostic)) return 'auth'
  if (status === 403 || /\b(?:permission[_ -]denied|HTTP\s*403)\b/iu.test(diagnostic)) return 'denied'
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up)\b/iu.test(diagnostic)) return 'network'
  return fallback
}

async function prepareGemini(cwd) {
  const project = join(cwd, '.gemini')
  await mkdir(project)
  await writeFile(join(project, 'settings.json'), JSON.stringify({
    hooksConfig: { enabled: false },
    skills: { enabled: false },
    tools: { core: [ACP_DISABLED_TOOL] },
    experimental: { enableAgents: false },
  }))
}

function connectionLaunch(spec, executable, cwd) {
  const args = [...(spec.args ?? [])]
  const extra = { ...spec.env }
  if (spec.kind === 'codex') {
    for (const feature of CODEX_DISABLED_FEATURES) args.push('-c', `features.${feature}=false`)
  }
  if (spec.id === 'gemini-cli') {
    // The workspace is our private temporary directory. The CLI retains its home
    // configuration and any credentials it loads from its own native store.
    Object.assign(extra, { GEMINI_CLI_TRUST_WORKSPACE: 'true', NO_BROWSER: '1' })
    args.push('--approval-mode', 'plan', '--allowed-mcp-server-names', ACP_DISABLED_TOOL, '--extensions', ACP_DISABLED_TOOL)
  }
  if (spec.kind === 'claude') {
    args.push('--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--disable-slash-commands', '--settings', '{"disableAllHooks":true}', '--tools', '', '--permission-mode', 'plan')
  }
  const launch = launchOf(executable, args)
  return { ...launch, env: agentEnv(executable, cleanEnv(extra)), options: { ...launch.options, cwd } }
}

function rpcProbe(kind, cwd, ready, finish) {
  let input = ''
  let controls
  const peer = new JsonRpcPeer(message => {
    const line = jsonLine(message)
    if (controls === undefined) input += line
    else controls.write(line)
  })
  peer.requestHandler = method => {
    if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } }
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return { decision: 'decline' }
    return undefined
  }
  const read = lineSplitter(line => peer.handleLine(line))
  const start = kind === 'codex' ? codexProbe : acpProbe
  // Gemini also uses -32000 for rejected endpoint configuration during session/new.
  void start(peer, cwd, ready, finish).catch(error => finish(errorStatus(error)))
  return {
    input,
    onStdout(text, nextControls) {
      controls = nextControls
      read(text)
    },
    close() { peer.close() },
  }
}

async function codexProbe(peer, cwd, ready, finish) {
  await peer.request('initialize', { clientInfo: CLIENT }, { timeout: 0 })
  ready()
  peer.notify('initialized', {})
  const { config } = await peer.request('config/read', { cwd, includeLayers: false }, { timeout: 0 }).catch(error => {
    if (error?.code !== -32601) throw error
    return {}
  })
  const mcpServers = Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map(key => [key, { enabled: false }]))
  const thread = await peer.request('thread/start', {
    cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
    baseInstructions: PROMPT,
    config: {
      mcp_servers: mcpServers, web_search: 'disabled',
      project_doc_max_bytes: 0,
    },
  }, { timeout: 0 })
  if (!hasText(thread?.thread?.id)) return finish('request')
  const threadId = thread.thread.id
  let answer = false
  peer.notificationHandler = (method, params) => {
    if (params?.threadId !== threadId) return
    if (method === 'item/completed' && ['agentMessage', 'agent_message'].includes(params.item?.type)) {
      answer ||= hasText(params.item.text)
    }
    if (method === 'turn/completed') {
      const turn = params.turn
      finish(turn?.status === 'completed' && answer ? 'ok' : errorStatus(turn?.error, 'request'))
    }
  }
  await peer.request('turn/start', { threadId, input: [{ type: 'text', text: PROMPT }] }, { timeout: 0 })
}

function readMode(reply) {
  const config = reply?.configOptions?.find(option => option?.category === 'mode')
  return config?.currentValue ?? reply?.modes?.currentModeId
}

async function setReadOnly(peer, reply, sessionId, confirmed) {
  const activeMode = readMode(reply)
  if (ACP_READ_ONLY.includes(activeMode)) return activeMode
  const config = reply?.configOptions?.find(option => option?.category === 'mode')
  const advertised = [
    ...(reply?.modes?.availableModes ?? []).map(mode => mode?.id),
    ...(config?.options ?? []).flatMap(option => option?.options?.map(child => child?.value) ?? [option?.value]),
  ]
  const modeId = ACP_READ_ONLY.find(id => advertised.includes(id))
  if (modeId === undefined) return undefined
  const options = { timeout: 0, onReply: (result, error) => { if (error === undefined) confirmed(readMode(result) ?? modeId) } }
  const result = config?.id === undefined
    ? await peer.request('session/set_mode', { sessionId, modeId }, options)
    : await peer.request('session/set_config_option', { sessionId, configId: config.id, value: modeId }, options)
  return (readMode(result) ?? modeId) === modeId ? modeId : undefined
}

async function acpProbe(peer, cwd, ready, finish) {
  const initialized = await peer.request('initialize', {
    protocolVersion: 1, clientInfo: CLIENT,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }, { timeout: 0 })
  ready()
  const reply = await peer.request('session/new', { cwd, mcpServers: [] }, { timeout: 0 })
  const sessionId = reply?.sessionId
  if (!hasText(sessionId)) return finish('request')
  let observedMode
  let prompting = false
  let answer = false
  peer.notificationHandler = (method, params) => {
    if (method !== 'session/update' || params?.sessionId !== sessionId) return
    const update = params.update
    if (update?.sessionUpdate === 'agent_message_chunk') answer ||= hasText(update.content?.text)
    const mode = update?.currentModeId ?? readMode(update)
    if (mode !== undefined) {
      observedMode = mode
      if (prompting && !ACP_READ_ONLY.includes(mode)) finish('unsupported')
    }
  }
  const mode = await setReadOnly(peer, reply, sessionId, value => { observedMode = value })
  if (mode === undefined || !ACP_READ_ONLY.includes(observedMode ?? mode)) return finish('unsupported')
  prompting = true
  const result = await peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: PROMPT }] }, { timeout: 0 })
  const status = result?.stopReason === 'end_turn' && answer ? 'ok' : 'request'
  if (initialized?.agentCapabilities?.sessionCapabilities?.close != null) {
    await peer.request('session/close', { sessionId }, { timeout: 500 }).catch(() => {})
  }
  finish(status)
}

function claudeProbe(ready, finish) {
  const input = jsonLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: PROMPT }] } })
  let answer = false
  return {
    input,
    onStdout: lineSplitter(line => {
      let event
      try { event = JSON.parse(line) } catch { return }
      if (event?.type === 'system' && event.subtype === 'init') ready()
      if (event?.type === 'assistant') {
        answer ||= event.message?.content?.some?.(block => block.type === 'text' && hasText(block.text)) === true
        if (event.error) finish(errorStatus({ message: event.error }, 'request'))
      }
      if (event?.type === 'result') {
        const ok = event.is_error !== true && event.subtype === 'success' && (answer || hasText(event.result))
        const message = [event.result, ...(Array.isArray(event.errors) ? event.errors : [])].filter(hasText).join(' ')
        finish(ok ? 'ok' : errorStatus({ message }, 'request'))
      }
    }),
  }
}

// Run a real request with the CLI's default model and native authentication.
// Keep the prompt, output, and errors out of MoMo conversations and logs.
export async function testLocalAgentConnection({ spec, executable, signal, timeoutMs = TIMEOUT_MS } = {}) {
  if (signal?.aborted) return { status: 'cancelled' }
  if (!hasText(executable)) return { status: 'launch' }
  if (!['codex', 'claude', 'acp'].includes(spec?.kind)) return { status: 'unsupported' }
  const stop = new AbortController()
  const effectiveSignal = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])
  let cwd
  let result
  let stderr = ''
  let stage = 'launch'
  let protocol
  let pendingClose
  const finish = (status) => {
    result ??= { status: status ?? stage }
    stop.abort()
  }
  const ready = () => { stage = 'request' }
  try {
    cwd = await mkdtemp(join(tmpdir(), 'dsb-cli-connection-'))
    if (spec.id === 'gemini-cli') await prepareGemini(cwd)
    const launch = connectionLaunch(spec, executable, cwd)
    protocol = spec.kind === 'claude' ? claudeProbe(ready, finish) : rpcProbe(spec.kind, cwd, ready, finish)
    const ended = await runProbeCommand(launch.file, launch.args, {
      env: launch.env, spawnOptions: launch.options, signal: effectiveSignal, timeoutMs,
      input: protocol.input, onStdout: protocol.onStdout,
      onStderr: chunk => { stderr = `${stderr}${chunk}`.slice(-4096) },
    })
    pendingClose = ended.pendingClose
    if (result !== undefined) return result
    if (signal?.aborted) return { status: 'cancelled' }
    if (ended.timedOut) return { status: 'timeout' }
    return { status: errorStatus(stderr, stage) }
  } catch {
    return { status: signal?.aborted ? 'cancelled' : stage }
  } finally {
    protocol?.close?.()
    if (cwd !== undefined) await cleanupWorkspace(cwd, pendingClose)
  }
}
