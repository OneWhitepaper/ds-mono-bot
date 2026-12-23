import { createHash, randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { redactSecretsForLog } from '../shared/secret-mask.js'
import { replaceFile } from './files.js'

const VERSION = 2
const MAX_BYTES = 8_192
const MAX_PREVIEW = 320

export function chatTailCache(rt) {
  const pathOf = sessionId => join(rt.home, 'chat-tail', `${createHash('sha256').update(sessionId).digest('hex')}.json`)

  async function read(sessionId, owner, revision, hidden) {
    let file
    try {
      file = await open(pathOf(sessionId), 'r')
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > MAX_BYTES) return undefined
      const buffer = Buffer.alloc(MAX_BYTES + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead > MAX_BYTES) return undefined
      const entry = JSON.parse(buffer.toString('utf8', 0, bytesRead))
      if (entry?.version !== VERSION || entry.sessionId !== sessionId || entry.owner !== owner
        || entry.revision !== revision || entry.hidden !== hidden
        || !Number.isSafeInteger(entry.nextSeq) || entry.nextSeq < 0) return undefined
      const { preview, lastAt, lastBotAt, latestTurn } = entry.tail ?? {}
      if (typeof preview !== 'string' || preview.length > MAX_PREVIEW || !Number.isFinite(lastAt)) return undefined
      return {
        nextSeq: entry.nextSeq,
        tail: {
          preview: redactSecretsForLog(rt.redactSecrets?.(preview) ?? preview),
          lastAt,
          ...(Number.isFinite(lastBotAt) ? { lastBotAt } : {}),
          ...(Number.isSafeInteger(latestTurn) && latestTurn > 0 ? { latestTurn } : {}),
        },
      }
    } catch { return undefined }
    finally { await file?.close().catch(() => {}) }
  }

  async function write(sessionId, owner, revision, hidden, nextSeq, tail, lease, current) {
    if (!lease || rt.groupVaultUnavailable?.()) return
    const target = pathOf(sessionId)
    const temp = `${target}.${randomUUID()}.tmp`
    const check = () => {
      if (!current() || rt.groupVaultUnavailable?.()) throw new Error('Chat preview changed')
      rt.assertTeamWriteLease(lease)
    }
    const preview = tail.preview.length > 65_536 ? '…' : redactSecretsForLog(rt.redactSecrets?.(tail.preview) ?? tail.preview).slice(0, MAX_PREVIEW)
    const entry = JSON.stringify({ version: VERSION, sessionId, owner, revision, hidden, nextSeq, tail: { ...tail, preview } })
    if (Buffer.byteLength(entry) > MAX_BYTES) return
    try {
      check()
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(temp, entry, { flag: 'wx', mode: 0o600 })
      await replaceFile(temp, target, check, { sync: true })
    } catch { /* an unverified preview is expendable */ }
    finally { await rm(temp, { force: true }).catch(() => {}) }
  }

  function forget(sessionId) {
    const lease = rt.teamWriteLease?.()
    if (lease === undefined) return
    try {
      rt.assertTeamWriteLease(lease)
      unlinkSync(pathOf(sessionId))
    } catch { /* an inaccessible cache is not needed for history or removal */ }
  }

  return { read, write, forget }
}
