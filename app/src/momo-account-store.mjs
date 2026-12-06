import * as filesystem from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export function createMoMoAccountStore({ userData, safeStorage, fs = filesystem, platform = process.platform, mockKeychain = false }) {
  const file = join(userData, 'momo-account.enc')
  const supported = () => {
    try {
      return !mockKeychain && safeStorage.isEncryptionAvailable()
        && !(platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    } catch { return false }
  }
  const failed = () => Object.assign(new Error('MoMo account secure storage is unavailable.'), { code: 'secure-storage-unavailable' })
  return {
    supported,
    async read() {
      let data
      try { data = await fs.readFile(file) } catch (error) { if (error.code === 'ENOENT') return undefined; throw failed() }
      if (!supported()) throw failed()
      try {
        const record = JSON.parse(safeStorage.decryptString(data))
        if (record?.version !== 1 || typeof record.issuer !== 'string') throw failed()
        return record
      } catch { throw failed() }
    },
    async write(record) {
      if (!supported()) throw failed()
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        const data = safeStorage.encryptString(JSON.stringify(record))
        await fs.mkdir(userData, { recursive: true, mode: 0o700 })
        const handle = await fs.open(temporary, 'wx', 0o600)
        try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
        await fs.rename(temporary, file)
      } catch { throw failed() } finally { await fs.unlink(temporary).catch(() => {}) }
    },
  }
}
