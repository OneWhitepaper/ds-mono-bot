import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { signAsync } from '@electron/osx-sign'

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
])

export function codeSigningIgnore({ ignore, binaries = [] } = {}) {
  const inherited = ignore == null ? [] : Array.isArray(ignore) ? ignore : [ignore]
  const explicit = new Set(binaries)
  return file => {
    if (inherited.some(rule => typeof rule === 'function' ? rule(file) : file.match(rule))) return true
    if (explicit.has(file) || statSync(file).isDirectory()) return false
    const descriptor = openSync(file, 'r')
    try {
      const header = Buffer.alloc(4)
      return readSync(descriptor, header, 0, 4, 0) !== 4 || !MACH_O_MAGICS.has(header.readUInt32BE(0))
    } finally {
      closeSync(descriptor)
    }
  }
}

// osx-sign treats binary data (including timezone tables and images) as code. The
// enclosing app/framework signature seals these resources; only Mach-O files need
// their own signature. Inspect bytes so nested libraries need no filename allowlist.
export function signMacApp(options, sign = signAsync) {
  return sign({ ...options, ignore: codeSigningIgnore(options) })
}

export default function sign(options) {
  return signMacApp(options)
}
