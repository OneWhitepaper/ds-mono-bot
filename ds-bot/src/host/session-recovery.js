// Host-side read-only detection, quarantine, and recovery guidance for corrupt DSH v4
// session logs (#2649, #2666).
//
// Strictly respects DSH's documented public APIs: resolves log paths via
// `ctx.sessionPersistence.stat(sessionId)` (falling back to DSH's own `(raw log: ...)`
// error annotation) and performs read-only fail-all inspection via `session-log-repair.js`.
// Never mutates, deletes, or overwrites DSH-owned session files or private caches.
import { isAbsolute } from 'node:path'
import {
  extractRawLogPath,
  inspectSessionLogFile,
  isCorruptSessionError,
  summarizeViolations,
} from './session-log-repair.js'
import { serviceOf } from './services.js'

const GUIDANCE_MARKER = 'ds-bot repair-session'

function quotePath(filePath, platform) {
  if (platform === 'win32') return "'" + filePath.replace(/['‘’‚‛]/gu, quote => quote + quote) + "'"
  return "'" + filePath.replaceAll("'", "'\\''") + "'"
}

const hasLogFormat = path => typeof path === 'string' && /\.jsonl(?:\.zstd)?$/iu.test(path)

export function buildSessionRecoveryCommands(logPath, platform = process.platform) {
  if (!hasLogFormat(logPath) || /[\p{Cc}\p{Cf}]/u.test(logPath)) return {}
  const quoted = quotePath(logPath, platform)
  return {
    checkCommand: 'ds-bot repair-session --check ' + quoted,
    recoveryCommand: 'ds-bot repair-session ' + quoted + ' ' + quotePath(logPath + '.repaired', platform),
  }
}

function buildGuidance({ logPath, status, repairable, violationSummary, checkCommand, recoveryCommand }) {
  const detail = violationSummary && violationSummary !== 'none' ? ` (${violationSummary})` : ''
  if (!checkCommand) return `Session log is corrupt${detail} and quarantined read-only. Use a fresh conversation or restore the log from a verified backup.`
  if (repairable) {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit MoMo bot, keep a backup of ${logPath ?? 'the session log'}, and run: ${recoveryCommand} (or inspect all violations with: ${checkCommand}).`
  }
  if (status === 'unrepairable' || status === 'parse-error') {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Inspect all violations with: ${checkCommand}.`
  }
  return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Run ${checkCommand} offline after quitting MoMo bot.`
}

export function install(rt) {
  const { ctx } = rt
  const quarantined = new Map()
  const inFlight = new Map()
  let disposed = false

  ctx.effect?.(() => () => {
    disposed = true
    inFlight.clear()
    quarantined.clear()
  }, 'ds-bot: session recovery')

  async function resolveLogPath(sessionId, error) {
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        if (typeof snapshot?.location?.path === 'string' && snapshot.location.path.length > 0) {
          return snapshot.location.path
        }
      } catch {
        // Fall back to the path reported in DSH's own corruption error.
      }
    }
    return extractRawLogPath(error)
  }

  async function noteCorruptSession(sessionId, error) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return undefined
    const existing = inFlight.get(sessionId)
    if (existing !== undefined) return existing

    const run = (async () => {
      const prior = quarantined.get(sessionId)
      const logPath = await resolveLogPath(sessionId, error)
      let inspection
      if (hasLogFormat(logPath) && isAbsolute(logPath)) {
        try {
          inspection = await inspectSessionLogFile(logPath)
        } catch (inspectError) {
          const detail = inspectError?.message ?? String(inspectError)
          inspection = {
            status: 'unrepairable',
            violations: [{ code: 'inspection-error', seq: -1, type: 'session', message: detail }],
            reason: detail,
          }
        }
      }
      const violations = Array.isArray(inspection?.violations) ? inspection.violations : []
      const violationSummary = summarizeViolations(violations)
      const otherSession = inspection?.sessionId !== undefined && inspection.sessionId !== sessionId
      const repairable = !otherSession && inspection?.status === 'repairable'
      const status = otherSession || inspection?.status === 'ok'
        ? 'unverified'
        : inspection?.status ?? 'unknown'
      const { checkCommand, recoveryCommand } = buildSessionRecoveryCommands(!otherSession && isAbsolute(logPath ?? '') ? logPath : undefined)
      const guidance = buildGuidance({
        logPath,
        status,
        repairable,
        violationSummary,
        checkCommand,
        recoveryCommand,
      })
      const record = {
        sessionId,
        detectedAt: prior?.detectedAt ?? Date.now(),
        errorMessage: String(error?.message ?? error ?? 'Session log is corrupt'),
        ...(logPath === undefined ? {} : { logPath }),
        status,
        repairable,
        ...(inspection?.strategy === undefined ? {} : { strategy: inspection.strategy }),
        movedBlocks: inspection?.movedBlocks ?? 0,
        rehomedToolResults: inspection?.rehomedToolResults ?? 0,
        droppedOrphanToolResults: inspection?.droppedOrphanToolResults ?? 0,
        repairedUnresolvedToolCalls: inspection?.repairedUnresolvedToolCalls ?? 0,
        violations,
        violationSummary,
        checkCommand,
        recoveryCommand,
        guidance,
      }
      if (disposed || inFlight.get(sessionId) !== run) return undefined
      quarantined.set(sessionId, record)
      if (prior === undefined) {
        rt.warn?.(
          'ds-bot: quarantined corrupt session %s (%s; %d violation(s): %s). %s',
          sessionId,
          status,
          violations.length,
          violationSummary,
          guidance,
        )
      }
      return record
    })()

    inFlight.set(sessionId, run)
    try {
      return await run
    } finally {
      if (inFlight.get(sessionId) === run) inFlight.delete(sessionId)
    }
  }

  async function decorateCorruptSessionError(sessionId, error) {
    const record = await noteCorruptSession(sessionId, error)
    const rawMessage = String(error?.message ?? 'Session unavailable')
    const message = record !== undefined && !rawMessage.includes(GUIDANCE_MARKER)
      ? `${rawMessage}\n${record.guidance}`
      : rawMessage
    const decorated = Object.assign(new Error(message, { cause: error }), {
      ...(error?.name ? { name: error.name } : {}),
      ...(error?.code !== undefined ? { code: error.code } : {}),
      ...(record === undefined ? {} : { corruptSession: record }),
    })
    return decorated
  }

  function clearCorruptSession(sessionId) {
    inFlight.delete(sessionId)
    quarantined.delete(sessionId)
  }

  async function inspectCorruptSession(sessionId, signal) {
    const past = rt.pastOwners?.get(sessionId)
    const hidden = rt.groupOwners?.has(sessionId) || (past?.botId && past.roomId)
    const known = past || rt.chatOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)
      || rt.roomOwners?.has(sessionId) || rt.agentOf?.(sessionId)
    if (hidden || !known) return null

    let record = quarantined.get(sessionId) ?? await inFlight.get(sessionId)
    if (!record) {
      const controller = serviceOf(ctx, 'sessionController')
      if (typeof controller?.events !== 'function') return null
      try {
        await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 1 }, signal)
        return null
      } catch (error) {
        if (signal?.aborted || !isCorruptSessionError(error)) return null
        record = await noteCorruptSession(sessionId, error)
      }
    }
    if (!record || signal?.aborted) return null
    return {
      sessionId: record.sessionId,
      status: record.status,
      repairable: record.repairable,
      violationSummary: record.violationSummary,
      checkCommand: record.checkCommand,
      recoveryCommand: record.repairable ? record.recoveryCommand : undefined,
      shell: process.platform === 'win32' ? 'PowerShell' : 'Terminal',
    }
  }

  Object.assign(rt, {
    isCorruptSessionError,
    noteCorruptSession,
    inspectCorruptSession,
    decorateCorruptSessionError,
    clearCorruptSession,
    corruptSessionOf: sessionId => quarantined.get(sessionId),
    corruptSessions: () => [...quarantined.values()],
  })
}
