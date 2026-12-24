import { stripVTControlCharacters } from 'node:util'
import { agentEnv, cleanEnv, launchOf, runProbeCommand } from './discover.js'
import { lineSplitter } from './lines.js'

const LOGIN_URL = 'https://auth.openai.com/codex/device'
const LOGIN_TIMEOUT = 10 * 60_000
const OUTPUT_LIMIT = 64 * 1024
const ACTIVE = new Set(['starting', 'waiting', 'signing-out', 'verifying'])

export function createCodexDeviceLogin({ beforeChange, verify, afterChange, runCommand = runProbeCommand }) {
  const runs = new Map()
  let disposed = false
  const view = route => runs.get(route)?.view ?? { state: 'idle' }
  const busy = route => ACTIVE.has(view(route).state)

  function end(run, state) {
    if (!ACTIVE.has(run.view.state)) return
    run.view = { state }
    run.controller.abort()
  }

  async function launch(run, { executable, spec }, args, login) {
    try {
      await beforeChange(run.route)
      if (!ACTIVE.has(run.view.state)) return
      let showCode = false
      let deviceCode
      let devicePage = false
      const collect = line => {
        const text = stripVTControlCharacters(line)
        if (/https:\/\/auth\.openai\.com\/codex\/device(?=\s|$)/u.test(text)) devicePage = true
        if (/one-time code|enter the code/iu.test(text)) showCode = true
        const match = /(?:^|\s)([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*$/u.exec(text)
        if (showCode && match !== null) deviceCode ??= match[1]
        if (devicePage && deviceCode !== undefined && run.view.state === 'starting') {
          run.view = { state: 'waiting', url: LOGIN_URL, code: deviceCode }
        }
      }
      const command = launchOf(executable, args)
      const result = await runCommand(command.file, command.args, {
        env: agentEnv(executable, cleanEnv(spec.env)),
        spawnOptions: { ...command.options, cwd: spec.profileDir },
        signal: run.controller.signal,
        timeoutMs: login ? LOGIN_TIMEOUT : 30_000,
        maxOutputBytes: OUTPUT_LIMIT,
        ...(login ? {
          onStdout: lineSplitter(collect, { maxLineChars: 4096 }),
          onStderr: lineSplitter(collect, { maxLineChars: 4096 }),
        } : {}),
      })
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

  function change(route, target, login) {
    if (disposed || busy(route) || runs.get(route)?.job !== undefined) return view(route)
    const run = { route, controller: new AbortController(), view: { state: login ? 'starting' : 'signing-out' } }
    runs.set(route, run)
    run.job = launch(run, target, login ? ['login', '--device-auth'] : ['logout'], login)
      .finally(() => { run.job = undefined })
    return run.view
  }

  return {
    view,
    busy: route => runs.get(route)?.job !== undefined,
    change,
    cancel(route) {
      const run = runs.get(route)
      if (run?.view.state === 'starting' || run?.view.state === 'waiting') end(run, 'cancelled')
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
