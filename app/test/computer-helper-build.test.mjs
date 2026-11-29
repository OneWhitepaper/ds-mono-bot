import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildComputerHelper, developerIdIdentity } from '../scripts/build-computer-helper.mjs'

const CERT = 'Developer ID Application: MoMo Release (7H3BA9HTRK)'

test('a single Developer ID Application identity is selected for the helper', () => {
  assert.equal(developerIdIdentity({ env: {}, list: () => '1) 0123456789012345678901234567890123456789 "' + CERT + '"\n' }), CERT)
  assert.equal(developerIdIdentity({ env: { CSC_NAME: CERT } }), CERT)
})

test('ambiguous, missing, and non-Developer ID identities stop distribution signing', () => {
  assert.throws(() => developerIdIdentity({ env: {}, list: () => '0 valid identities found' }), /No valid Developer ID/)
  const list = '1) ' + '1'.repeat(40) + ' "' + CERT + '"\n2) ' + '2'.repeat(40) + ' "Developer ID Application: Another (ABC1234XYZ)"\n'
  assert.throws(() => developerIdIdentity({ env: {}, list: () => list }), /More than one/)
  assert.throws(() => developerIdIdentity({ env: { CSC_NAME: 'Apple Development: Dev (ABC1234XYZ)' } }), /Developer ID Application/)
})

test('non-macOS hosts skip the native macOS bundle build', () => {
  assert.deepEqual(buildComputerHelper({ platform: 'linux', arch: 'x64' }), { skipped: true })
})

test('a different Developer ID team fails before building an unusable helper', () => {
  const other = 'Developer ID Application: Another (ABC1234XYZ)'
  assert.throws(() => developerIdIdentity({ env: { CSC_NAME: other } }), /requires Developer ID team 7H3BA9HTRK/)
  assert.throws(() => developerIdIdentity({ env: {}, list: () => '1) ' + '1'.repeat(40) + ' "' + other + '"\n' }), /requires Developer ID team 7H3BA9HTRK/)
  assert.throws(() => buildComputerHelper({ platform: 'darwin', arch: process.arch, identity: other }), /requires Developer ID team 7H3BA9HTRK/)
})

test('the native helper must match the architecture of the packaging Node', () => {
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  assert.throws(() => buildComputerHelper({ platform: 'darwin', arch: other, identity: CERT }), /Build MoMo Computer Use with a/)
})
