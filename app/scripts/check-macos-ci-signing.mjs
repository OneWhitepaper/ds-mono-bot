import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { developerIdIdentity } from './build-computer-helper.mjs'

const exec = promisify(execFile)

export async function checkMacCiSigning({ env = process.env, run = exec } = {}) {
  const enabled = env.MOMO_SIGNED_PACKAGE_CI?.trim() ?? ''
  if (enabled === '' || enabled === '0') return { ready: false }
  if (enabled !== '1') throw new Error('MOMO_SIGNED_PACKAGE_CI must be 1 to enable signed macOS packaging, or 0 to disable it.')
  const profile = env.MOMO_NOTARY_PROFILE?.trim()
  if (!profile) throw new Error('Signed macOS CI requires MOMO_NOTARY_PROFILE naming a provisioned notarytool Keychain profile.')
  const { stdout } = await run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { timeout: 60_000 })
  const identity = developerIdIdentity({ env, list: () => stdout })
  if (!stdout.includes(`"${identity}"`)) {
    throw new Error('The configured MoMo signing identity is not the available Developer ID Application certificate.')
  }
  try {
    await run('/usr/bin/xcrun', ['notarytool', 'history', '--keychain-profile', profile, '--output-format', 'json'], { timeout: 60_000 })
  } catch {
    throw new Error('The configured notarytool Keychain profile is unavailable or cannot authenticate. Provision the trusted runner before enabling signed macOS CI.')
  }
  return { ready: true, identity }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await checkMacCiSigning()
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ready=${String(result.ready)}\n`)
    if (result.ready) {
      if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `CSC_NAME=${result.identity}\n`)
    } else {
      console.log('::warning::macOS signed distribution, install and update are not verified; this run checks source and the Swift helper.')
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'macOS source and Swift helper verification runs without Apple credentials. macOS signed distribution, install and update are **not verified**. To enable them, provision the trusted runner Keychain and set `MOMO_SIGNED_PACKAGE_CI=1` and `MOMO_NOTARY_PROFILE` repository variables.\n')
      }
    }
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  }
}
