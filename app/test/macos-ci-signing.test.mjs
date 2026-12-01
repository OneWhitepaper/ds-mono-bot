import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = new URL('../scripts/check-macos-ci-signing.mjs', import.meta.url)

test('credential-free macOS verification reports signed distribution as unverified', () => {
  const work = mkdtempSync(join(tmpdir(), 'momo-ci-signing-'))
  try {
    const output = join(work, 'output')
    const summary = join(work, 'summary')
    const result = spawnSync(process.execPath, [fileURLToPath(script)], {
      encoding: 'utf8',
      env: { ...process.env, MOMO_SIGNED_PACKAGE_CI: '', MOMO_NOTARY_PROFILE: '', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, 'utf8'), 'ready=false\n')
    assert.match(result.stdout, /::warning::.*signed distribution.*not verified/)
    assert.match(readFileSync(summary, 'utf8'), /source.*Swift helper/)
    assert.match(readFileSync(summary, 'utf8'), /signed.*install.*update.*not verified/)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('disabled signed packaging never queries the runner Keychain', async () => {
  const { checkMacCiSigning } = await import(script)
  assert.deepEqual(await checkMacCiSigning({ env: {}, run: async () => { throw new Error('Keychain must not be accessed') } }), { ready: false })
})

test('enabled signed packaging requires a real MoMo identity and authenticated notary profile', async () => {
  const { checkMacCiSigning } = await import(script)
  const identity = 'Developer ID Application: MoMo Release (7H3BA9HTRK)'
  const calls = []
  const result = await checkMacCiSigning({
    env: { MOMO_SIGNED_PACKAGE_CI: '1', MOMO_NOTARY_PROFILE: 'momo-ci' },
    run: async (file, args) => {
      calls.push([file, args])
      return { stdout: file === '/usr/bin/security' ? `1) ${'1'.repeat(40)} "${identity}"\n` : '{}' }
    },
  })
  assert.deepEqual(result, { ready: true, identity })
  assert.deepEqual(calls, [
    ['/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']],
    ['/usr/bin/xcrun', ['notarytool', 'history', '--keychain-profile', 'momo-ci', '--output-format', 'json']],
  ])
})

test('enabled signed packaging fails closed on missing identity or invalid notary profile', async () => {
  const { checkMacCiSigning } = await import(script)
  const env = { MOMO_SIGNED_PACKAGE_CI: '1', MOMO_NOTARY_PROFILE: 'momo-ci' }
  await assert.rejects(checkMacCiSigning({ env: { MOMO_SIGNED_PACKAGE_CI: '1' } }), /requires MOMO_NOTARY_PROFILE/)
  await assert.rejects(checkMacCiSigning({ env, run: async () => ({ stdout: '0 valid identities found' }) }), /No valid Developer ID/)
  await assert.rejects(checkMacCiSigning({ env: { ...env, CSC_NAME: 'Developer ID Application: MoMo Release (7H3BA9HTRK)' }, run: async () => ({ stdout: '0 valid identities found' }) }), /not the available Developer ID/)
  await assert.rejects(checkMacCiSigning({ env, run: async () => ({ stdout: `1) ${'1'.repeat(40)} "Developer ID Application: Other (ABC1234XYZ)"\n` }) }), /requires Developer ID team/)
  await assert.rejects(checkMacCiSigning({
    env,
    run: async file => {
      if (file === '/usr/bin/security') return { stdout: `1) ${'1'.repeat(40)} "Developer ID Application: MoMo Release (7H3BA9HTRK)"\n` }
      throw new Error('Authentication failed')
    },
  }), /profile is unavailable or cannot authenticate/)
})

test('an explicitly selected available MoMo identity works alongside other certificates', async () => {
  const { checkMacCiSigning } = await import(script)
  const identity = 'Developer ID Application: MoMo Release (7H3BA9HTRK)'
  const result = await checkMacCiSigning({
    env: { MOMO_SIGNED_PACKAGE_CI: '1', MOMO_NOTARY_PROFILE: 'momo-ci', CSC_NAME: identity },
    run: async file => ({ stdout: file === '/usr/bin/security'
      ? `1) ${'1'.repeat(40)} "Developer ID Application: Other (ABC1234XYZ)"\n2) ${'2'.repeat(40)} "${identity}"\n`
      : '{}' }),
  })
  assert.deepEqual(result, { ready: true, identity })
})
