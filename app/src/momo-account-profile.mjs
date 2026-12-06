import { createHash } from 'node:crypto'
import { join } from 'node:path'

export function momoAccountKey(identity) {
  if (!identity) return undefined
  if (typeof identity.issuer !== 'string' || !Number.isSafeInteger(identity.id) || identity.id <= 0) throw new Error('Invalid MoMo account identity.')
  return createHash('sha256').update(`${identity.issuer}\0${identity.id}`).digest('hex')
}

export function momoAccountPlaces(base, identity) {
  const key = momoAccountKey(identity)
  if (!key) return { ...base }
  return { dataDir: join(base.dataDir, 'momo-accounts', key, 'data'),
    workspace: join(base.dataDir, 'momo-accounts', key, 'workspace') }
}

export function momoAccountShellData(userData, identity) {
  const key = momoAccountKey(identity)
  return key ? join(userData, 'momo-accounts', key) : userData
}
