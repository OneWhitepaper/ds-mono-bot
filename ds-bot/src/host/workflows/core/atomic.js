import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Only workflow state uses this writer; replayed file steps always use the host executor.
export function writeFileAtomic(path, data, options = {}) {
  const temporary = join(dirname(path), `.workflow-${randomUUID()}.tmp`)
  let fd
  try {
    fd = openSync(temporary, 'wx', options.mode ?? 0o600)
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, path)
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(temporary, { force: true })
  }
}
