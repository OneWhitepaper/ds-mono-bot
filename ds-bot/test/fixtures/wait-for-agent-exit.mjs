import { once } from 'node:events'

export function waitForAgentExit(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  // Windows starts taskkill to retire the process tree. Its startup can take
  // longer than the agent exchange when the full test suite is spawning CLIs.
  return once(child, 'exit', { signal: AbortSignal.timeout(10_000) })
}
