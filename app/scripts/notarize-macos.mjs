import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** Submit a signed macOS app using an existing notarytool Keychain profile, then staple its ticket. */
export async function notarizeMacApp(appPath, {
  profile = process.env.MOMO_NOTARY_PROFILE,
  run = exec,
  tempRoot = tmpdir(),
} = {}) {
  if (typeof profile !== 'string' || profile.trim() === '') {
    throw new Error('Apple notarization is not configured. Set MOMO_NOTARY_PROFILE to an existing notarytool Keychain profile name.')
  }
  const work = await mkdtemp(join(tempRoot, 'momo-notary-'))
  const archive = join(work, 'MoMo-notarization.zip')
  try {
    await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, archive])
    const { stdout } = await run('/usr/bin/xcrun', [
      'notarytool', 'submit', archive, '--keychain-profile', profile.trim(), '--wait', '--output-format', 'json',
    ], { timeout: 60 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 })
    let result
    try { result = JSON.parse(stdout) }
    catch (error) { throw new Error('Apple notarytool did not return a valid submission result.', { cause: error }) }
    if (result.status !== 'Accepted') {
      throw new Error(`Apple notarization was not accepted (status: ${String(result.status ?? 'unknown')}, id: ${String(result.id ?? 'unknown')}).`)
    }
    await run('/usr/bin/xcrun', ['stapler', 'staple', appPath])
    await run('/usr/bin/xcrun', ['stapler', 'validate', appPath])
    return { id: result.id, status: result.status }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

/** electron-builder afterSign hook; non-macOS builds do not need Apple notarization. */
export default async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appPath = context.appOutDir && context.packager?.appInfo?.productFilename
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
    : undefined
  if (!appPath) throw new Error('electron-builder did not provide the signed MoMo macOS app path.')
  if (process.env.MOMO_SKIP_NOTARIZATION === '1') {
    console.warn('MoMo bot: skipping Apple notarization by explicit MOMO_SKIP_NOTARIZATION=1; this app is not ready for distribution.')
    return
  }
  const result = await notarizeMacApp(appPath)
  console.log(`MoMo bot: Apple notarization accepted (${result.id}); ticket stapled and validated.`)
}
