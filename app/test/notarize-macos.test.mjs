import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { notarizeMacApp } from '../scripts/notarize-macos.mjs'

test('notarization requires a named Keychain profile before creating an archive', async () => {
  let calls = 0
  await assert.rejects(notarizeMacApp('/fixture/MoMo bot.app', { profile: '', run: async () => { calls++ } }), /MOMO_NOTARY_PROFILE/)
  assert.equal(calls, 0)
})

test('accepted notarization staples and validates the exact signed app', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'momo-notarize-test-'))
  const calls = []
  try {
    const result = await notarizeMacApp('/fixture/MoMo bot.app', {
      profile: 'MoMo-release', tempRoot,
      run: async (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === 'notarytool') return { stdout: JSON.stringify({ id: 'submission-123', status: 'Accepted' }) }
        return { stdout: '', stderr: '' }
      },
    })
    assert.deepEqual(result, { id: 'submission-123', status: 'Accepted' })
    assert.deepEqual(calls.map(call => [call.command, call.args[0]]), [
      ['/usr/bin/ditto', '-c'],
      ['/usr/bin/xcrun', 'notarytool'],
      ['/usr/bin/xcrun', 'stapler'],
      ['/usr/bin/xcrun', 'stapler'],
    ])
    assert.equal(calls[1].args[0], 'notarytool')
    assert.equal(calls[1].args[calls[1].args.indexOf('--keychain-profile') + 1], 'MoMo-release')
    assert.equal(calls[2].args[1], 'staple')
    assert.equal(calls[3].args[1], 'validate')
    assert.deepEqual(readdirSync(tempRoot), [])
  } finally { rmSync(tempRoot, { recursive: true, force: true }) }
})

test('rejected or malformed notarization never staples a ticket and cleans its archive', async () => {
  for (const stdout of [JSON.stringify({ id: 'bad-123', status: 'Invalid' }), 'not json']) {
    const tempRoot = mkdtempSync(join(tmpdir(), 'momo-notarize-test-'))
    let stapled = false
    try {
      await assert.rejects(notarizeMacApp('/fixture/MoMo bot.app', {
        profile: 'MoMo-release', tempRoot,
        run: async (_command, args) => {
          if (args[0] === 'notarytool') return { stdout }
          if (args[0] === 'stapler') stapled = true
          return { stdout: '' }
        },
      }))
      assert.equal(stapled, false)
      assert.deepEqual(readdirSync(tempRoot), [])
    } finally { rmSync(tempRoot, { recursive: true, force: true }) }
  }
})

test('the named Keychain profile is passed to notarytool', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'momo-notarize-test-'))
  const calls = []
  try {
    await notarizeMacApp('/fixture/MoMo bot.app', {
      tempRoot, profile: 'profile-name-not-secret',
      run: async (command, args) => {
        calls.push([command, args])
        return { stdout: args[0] === 'notarytool' ? '{"id":"x","status":"Accepted"}' : '' }
      },
    })
    assert.ok(calls[1][1].includes('profile-name-not-secret'))
    assert.deepEqual(readdirSync(tempRoot), [])
  } finally { rmSync(tempRoot, { recursive: true, force: true }) }
})
