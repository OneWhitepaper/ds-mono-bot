// These fixtures use disposable ad-hoc seals. Release identity and notarization
// checks are asserted at their boundary without using the user's signing key.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const appRequirement = '-R=anchor apple generic and identifier "io.github.onewhitepaper.momobot" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "7H3BA9HTRK"'
const helperRequirement = appRequirement.replace('io.github.onewhitepaper.momobot', 'io.github.onewhitepaper.momocomputeruse')

export function assertMoMoSigningChecks(calls) {
  const signatures = calls.filter(call => call.file === '/usr/bin/codesign')
  assert.equal(signatures.length, 2)
  assert.deepEqual(signatures[0].args.slice(0, -1), ['--verify', '--deep', '--strict', appRequirement])
  assert.deepEqual(signatures[1].args.slice(0, -1), ['--verify', '--deep', '--strict', helperRequirement])
  assert.equal(signatures[1].args.at(-1), join(signatures[0].args.at(-1), 'Contents', 'Resources', 'momo-computer-use', 'MoMo Computer Use.app'))
  assert.deepEqual(calls.find(call => call.file === '/usr/sbin/spctl')?.args, ['--assess', '--type', 'execute', signatures[0].args.at(-1)])
}

export function fixtureSigningVerifier(realExecFile, calls) {
  return (file, args, options, callback) => {
    if (file === '/usr/bin/codesign' && args.some(arg => arg.startsWith('-R='))) {
      calls.push({ file, args })
      // Still verify the real fixture's integrity; it has no Developer ID identity.
      return realExecFile(file, args.filter(arg => !arg.startsWith('-R=')), options, callback)
    }
    if (file === '/usr/sbin/spctl') {
      calls.push({ file, args })
      callback(null, '', '')
      return
    }
    return realExecFile(file, args, options, callback)
  }
}

export function buildAdHocComputerHelper(appPath, version) {
  const helper = join(appPath, 'Contents', 'Resources', 'momo-computer-use', 'MoMo Computer Use.app')
  const macos = join(helper, 'Contents', 'MacOS')
  mkdirSync(macos, { recursive: true })
  writeFileSync(join(helper, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.github.onewhitepaper.momocomputeruse</string>
    <key>CFBundleExecutable</key><string>MoMo Computer Use</string>
    <key>CFBundleShortVersionString</key><string>${version}</string>
    <key>CFBundlePackageType</key><string>APPL</string>
  </dict></plist>`)
  const executable = join(macos, 'MoMo Computer Use')
  writeFileSync(executable, '#!/bin/sh\nexit 0\n')
  chmodSync(executable, 0o755)
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', helper])
}
