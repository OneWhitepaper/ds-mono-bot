// Builds the separately signed MoMo Computer Use.app bundled with the desktop app.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APPLE_TEAM_ID, COMPUTER_USE_BUNDLE_ID } from '../src/legacy.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const appRoot = join(here, '..')
const packageRoot = join(appRoot, 'native', 'momo-computer-use')
const outputRoot = join(appRoot, 'build', 'momo-computer-use')
const bundleName = 'MoMo Computer Use.app'
const bundleId = COMPUTER_USE_BUNDLE_ID
const executableName = 'momo-computer-use'
const iconSource = join(appRoot, 'assets', 'icon.png')
const DEVELOPER_ID_IDENTITY = /^Developer ID Application: .+ \([A-Z0-9]{10}\)$/u
const MOMO_TEAM_ID = APPLE_TEAM_ID

function requireMomoIdentity(identity) {
  if (typeof identity !== 'string' || !DEVELOPER_ID_IDENTITY.test(identity)) {
    throw new Error('MoMo Computer Use must be signed with a Developer ID Application certificate.')
  }
  if (!identity.endsWith(`(${MOMO_TEAM_ID})`)) {
    throw new Error(`MoMo Computer Use requires Developer ID team ${MOMO_TEAM_ID} to match the signed desktop host authorization policy.`)
  }
  return identity
}

function runResult(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr ?? result.error?.message ?? '').trim()
    throw new Error(`${command} ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`, { cause: result.error })
  }
  return result
}

function run(command, args, options = {}) {
  return runResult(command, args, options).stdout.trim()
}

export function developerIdIdentity({ env = process.env, list = () => run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']) } = {}) {
  const supplied = env.CSC_NAME?.trim()
  if (supplied) {
    if (!DEVELOPER_ID_IDENTITY.test(supplied)) throw new Error('CSC_NAME must name a Developer ID Application certificate for MoMo Computer Use.')
    return requireMomoIdentity(supplied)
  }
  const identities = [...list().matchAll(/^\s*\d+\)\s+([A-F0-9]{40})\s+"(Developer ID Application:[^"]+)"\s*$/gmu)]
  if (identities.length === 0) throw new Error('No valid Developer ID Application certificate is available. Install the MoMo distribution certificate or set CSC_NAME.')
  if (identities.length > 1) throw new Error('More than one Developer ID Application certificate is available. Set CSC_NAME to select MoMo bot’s signing identity.')
  return requireMomoIdentity(identities[0][2])
}

function plistString(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function infoPlist(version) {
  const display = 'MoMo Computer Use'
  const keys = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleDisplayName: display,
    CFBundleExecutable: executableName,
    CFBundleIdentifier: bundleId,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: display,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: '14.0',
    LSUIElement: true,
    NSScreenCaptureUsageDescription: 'MoMo Computer Use captures a screenshot only after MoMo bot authorizes an application.',
    NSAccessibilityUsageDescription: 'MoMo Computer Use reads accessibility controls only after MoMo bot authorizes an application.',
    NSHumanReadableCopyright: `Copyright ${new Date().getFullYear()} MoMo bot contributors`,
  }
  const entries = Object.entries(keys).map(([key, value]) => `<key>${key}</key>${typeof value === 'boolean' ? (value ? '<true/>' : '<false/>') : `<string>${plistString(value)}</string>`}`).join('\n  ')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  ${entries}\n  <key>CFBundleIconFile</key><string>MoMoComputerUse</string>\n</dict></plist>\n`
}

function makeIcon(resources) {
  if (!existsSync(iconSource)) throw new Error(`MoMo cat icon source is missing: ${iconSource}`)
  const work = mkdtempSync(join(tmpdir(), 'momo-computer-use-icon-'))
  const iconset = join(work, 'MoMoComputerUse.iconset')
  mkdirSync(iconset)
  try {
    for (const size of [16, 32, 128, 256, 512]) {
      const out = join(iconset, `icon_${size}x${size}.png`)
      run('/usr/bin/sips', ['-z', String(size), String(size), iconSource, '--out', out])
      const retina = size * 2
      const retinaOut = join(iconset, `icon_${size}x${size}@2x.png`)
      run('/usr/bin/sips', ['-z', String(retina), String(retina), iconSource, '--out', retinaOut])
    }
    run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'MoMoComputerUse.icns')])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function buildComputerHelper({ platform = process.platform, arch = process.arch, identity, version = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')).version } = {}) {
  if (platform !== 'darwin') return { skipped: true }
  if (!['arm64', 'x64'].includes(arch)) throw new Error(`MoMo Computer Use does not support macOS ${arch}.`)
  if (arch !== process.arch) throw new Error(`Build MoMo Computer Use with a ${arch} Node process so its executable matches the desktop app.`)
  const signingIdentity = requireMomoIdentity(identity ?? developerIdIdentity())
  const scratch = join(outputRoot, 'swift-build')
  const releaseBinary = join(scratch, 'release', executableName)
  const bundle = join(outputRoot, bundleName)
  const contents = join(bundle, 'Contents')
  const macOS = join(contents, 'MacOS')
  const resources = join(contents, 'Resources')
  mkdirSync(outputRoot, { recursive: true })
  run('/usr/bin/xcrun', ['swift', 'build', '--package-path', packageRoot, '--configuration', 'release', '--build-path', scratch])
  if (!existsSync(releaseBinary)) throw new Error(`Swift did not produce ${releaseBinary}`)
  rmSync(bundle, { recursive: true, force: true })
  mkdirSync(macOS, { recursive: true })
  mkdirSync(resources, { recursive: true })
  cpSync(releaseBinary, join(macOS, executableName))
  makeIcon(resources)
  writeFileSync(join(contents, 'Info.plist'), infoPlist(version))
  run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', signingIdentity, '--identifier', bundleId, bundle])
  run('/usr/bin/codesign', ['--verify', '--strict', bundle])
  const details = runResult('/usr/bin/codesign', ['-dv', '--verbose=4', bundle]).stderr
  if (!details.split('\n').includes(`TeamIdentifier=${MOMO_TEAM_ID}`)) throw new Error(`The helper signature must belong to MoMo Developer ID team ${MOMO_TEAM_ID}.`)
  return { bundle, executable: join(macOS, executableName), identity: signingIdentity }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = buildComputerHelper()
  if (result.skipped) console.log('computer-use: macOS helper build skipped on this platform')
  else console.log(`computer-use: built and verified ${result.bundle}`)
}

