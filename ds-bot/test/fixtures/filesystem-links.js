import { symlinkSync } from 'node:fs'

export const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

export function fileSymlink(t, target, path) {
  try {
    symlinkSync(target, path, 'file')
    return true
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error?.code)) throw error
    t.skip('Creating file symlinks requires permission on this Windows test host')
    return false
  }
}
