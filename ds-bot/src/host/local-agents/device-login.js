import { stripVTControlCharacters } from 'node:util'
import { agentEnv, cleanEnv, launchOf, runProbeCommand } from './discover.js'
import { lineSplitter } from './lines.js'

const LOGIN_URL = 'https://auth.openai.com/codex/device'
const LOGIN_TIMEOUT = 10 * 60_000
const OUTPUT_LIMIT = 64 * 1024
const ACTIVE = new Set(['starting', 'waiting', 'submitting', 'signing-out', 'verifying'])
const CLAUDE_AUTHORIZE = new Set(['https://claude.ai/oauth/authorize', 'https://console.anthropic.com/oauth/authorize', 'https://platform.claude.com/oauth/authorize'])
const CLAUDE_PARAMETERS = new Set(['code', 'client_id', 'response_type', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state'])
const CLAUDE_CALLBACKS = new Set(['https://console.anthropic.com/oauth/code/callback', 'https://platform.claude.com/oauth/code/callback'])
const CLAUDE_PROMPT = /(?:paste|enter) (?:the |your )?(?:authorization |login )?code here/iu
const GROK_HOSTS = new Set(['accounts.x.ai', 'auth.x.ai'])
const GROK_CODE = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/u
const BROWSER_LOGINS = new Map([
  ['local-cursor-cli', { login: ['login'], logout: ['logout'], env: { NO_OPEN_BROWSER: '', CURSOR_API_KEY: '' } }],
  ['local-devin-cli', { login: ['auth', 'login'], logout: ['auth', 'logout'], env: { WINDSURF_API_KEY: '' } }],
  ['local-antigravity', { login: ['login'], logout: ['logout'], status: { args: ['login', '--status'], statusExitCodes: true } }],
])

export const browserLoginOf = route => BROWSER_LOGINS.get(route)
export const globalLoginKind = route => route === 'local-grok-cli' ? 'grok' : browserLoginOf(route) ? 'browser' : undefined

export function managedLoginKind(profile) {
  if (profile?.configDir !== undefined) return undefined
  if (profile?.baseRoute === 'local-codex-cli') return 'device'
  if (profile?.baseRoute === 'local-claude-code') return 'claude'
  return undefined
}

function claudeAuthorizeUrl(line) {
  const raw = line.match(/https:\/\/[^\s<>"']+/u)?.[0]
  if (raw === undefined || raw.length > 4096) return undefined
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.hash || !CLAUDE_AUTHORIZE.has(url.origin + url.pathname)) return undefined
    const keys = new Set()
    for (const [key, value] of url.searchParams) {
      if (keys.has(key) || !CLAUDE_PARAMETERS.has(key) || (key === 'code' && value !== 'true')) return undefined
      keys.add(key)
    }
    if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256'
      || !url.searchParams.get('client_id') || !url.searchParams.get('code_challenge') || !url.searchParams.get('state')) return undefined
    const callback = new URL(url.searchParams.get('redirect_uri'))
    if (callback.username || callback.password || callback.search || callback.hash) return undefined
    const loopback = callback.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) && callback.port !== ''
    if (!loopback && !CLAUDE_CALLBACKS.has(callback.href)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

function grokDevicePage(line) {
  const raw = line.match(/https:\/\/(?:accounts|auth)\.x\.ai\/[^\s<>"']+/iu)?.[0]
  if (!raw || raw.length > 512) return undefined
  try {
    const url = new URL(raw)
    if (!GROK_HOSTS.has(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
      || !/^\/(?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9_-]*\/?$/iu.test(url.pathname)) return undefined
    const params = [...url.searchParams]
    if (params.length > 1 || params.some(([key, value]) => key !== 'user_code' || !GROK_CODE.test(value))) return undefined
    return { url: url.origin + url.pathname, code: params[0]?.[1] }
  } catch {
    return undefined
  }
}

export function createManagedLogin({ beforeChange, verify, afterChange, runCommand = runProbeCommand }) {
  const runs = new Map()
  let disposed = false
  const view = route => runs.get(route)?.view ?? { state: 'idle' }
  const busy = route => ACTIVE.has(view(route).state)
  function end(run, state) {
    if (!ACTIVE.has(run.view.state)) return
    run.view = { state }
    run.controller.abort()
  }

  async function launch(run, { executable, spec }, kind, login) {
    try {
      await beforeChange(run.route)
      if (!ACTIVE.has(run.view.state)) return
      const browser = kind === 'browser' ? browserLoginOf(run.route) : undefined
      let authUrl
      let acceptsCode = false
      let showCode = false
      let deviceCode
      let devicePage = false
      const collect = line => {
        const text = stripVTControlCharacters(line)
        if (kind === 'grok') {
          const page = grokDevicePage(text)
          authUrl ??= page?.url
          deviceCode ??= page?.code ?? (GROK_CODE.test(text) ? text : undefined)
          if (authUrl && deviceCode && run.view.state === 'starting') {
            run.view = { state: 'waiting', url: authUrl, code: deviceCode }
          }
          return
        }
        if (kind === 'claude') {
          authUrl ??= claudeAuthorizeUrl(text)
          acceptsCode ||= CLAUDE_PROMPT.test(text)
          if ((authUrl || acceptsCode) && (run.view.state === 'starting' || run.view.state === 'waiting')) {
            run.view = { state: 'waiting', ...(authUrl ? { url: authUrl } : {}), acceptsCode }
          }
          return
        }
        if (/https:\/\/auth\.openai\.com\/codex\/device(?=\s|$)/u.test(text)) devicePage = true
        if (/one-time code|enter the code/iu.test(text)) showCode = true
        const match = /(?:^|\s)([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*$/u.exec(text)
        if (showCode && match !== null) deviceCode ??= match[1]
        if (devicePage && deviceCode !== undefined && run.view.state === 'starting') {
          run.view = { state: 'waiting', url: LOGIN_URL, code: deviceCode }
        }
      }
      const args = browser ? (login ? browser.login : browser.logout)
        : kind === 'claude' ? ['auth', login ? 'login' : 'logout']
        : login ? ['login', '--device-auth'] : ['logout']
      const collectOutput = login && browser === undefined
      const command = launchOf(executable, args)
      if (login && browser) run.view = { state: 'waiting' }
      const read = () => {
        const split = lineSplitter(collect, { maxLineChars: 4096 })
        return (chunk, stdin) => {
          if (kind === 'claude') run.stdin = stdin
          split(chunk)
          // The CLI may leave its input prompt on the current line.
          if (kind === 'claude' && CLAUDE_PROMPT.test(chunk)) collect(chunk)
        }
      }
      const result = await runCommand(command.file, command.args, {
        env: agentEnv(executable, cleanEnv({ ...spec.env, ...browser?.env })),
        spawnOptions: { ...command.options, cwd: spec.profileDir },
        signal: run.controller.signal,
        timeoutMs: login ? LOGIN_TIMEOUT : 30_000,
        maxOutputBytes: OUTPUT_LIMIT,
        onStdout: collectOutput ? read() : undefined,
        onStderr: collectOutput ? read() : undefined,
      })
      run.stdin = undefined
      if (!ACTIVE.has(run.view.state)) return
      if (!result.ok) { end(run, result.timedOut ? 'expired' : 'failed'); return }
      run.view = { state: 'verifying' }
      await afterChange(run.route)
      const verified = await verify(run.route, login)
      end(run, verified ? (login ? 'done' : 'signed-out') : 'failed')
    } catch {
      end(run, 'failed')
    }
  }

  function change(route, target, kind, login) {
    if (disposed || busy(route) || runs.get(route)?.job !== undefined) return view(route)
    const run = { route, controller: new AbortController(), view: { state: login ? 'starting' : 'signing-out' } }
    runs.set(route, run)
    run.job = launch(run, target, kind, login)
      .finally(() => { run.stdin = undefined; run.job = undefined })
    return run.view
  }

  return {
    view,
    busy: route => runs.get(route)?.job !== undefined,
    change,
    submit(route, code) {
      const run = runs.get(route)
      if (run?.view.state !== 'waiting' || run.view.acceptsCode !== true || run.stdin === undefined
        || typeof code !== 'string' || !/^[A-Za-z0-9_~.#+=/-]{1,2048}$/u.test(code)) return undefined
      run.view = { state: 'submitting' }
      run.stdin.write(code + '\n')
      run.stdin.end()
      return run.view
    },
    cancel(route) {
      const run = runs.get(route)
      if (['starting', 'waiting', 'submitting'].includes(run?.view.state)) end(run, 'cancelled')
      return view(route)
    },
    forget(route) { if (!busy(route) && runs.get(route)?.job === undefined) runs.delete(route) },
    async dispose() {
      disposed = true
      const active = [...runs.values()]
      for (const run of active) end(run, 'cancelled')
      await Promise.all(active.map(run => run.job))
      runs.clear()
    },
  }
}
