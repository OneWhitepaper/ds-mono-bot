import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appIdentity, cuaTree, identityElement } from '../src/host/workflows/computer-target.js'

const state = tree => ({ truncated: false, tree: `AX scope=window offsets=UTF-16\n${tree}` })

test('public CUA text-tree parsing retains stable labels and ancestry without field contents', () => {
  const elements = cuaTree(state('- AXWindow "Fixture"\n  - AXGroup "Form"\n    - [3] AXTextField focused valueWritable=true "Message" = "private field contents"'))
  assert.deepEqual(identityElement(elements, '3').identity, { role: 'AXTextField', label: 'Message', path: ['AXGroup:Form'] })
  assert.equal(JSON.stringify(elements).includes('private field contents'), false)
})

test('an unlabeled field never borrows its held value as a stable label', () => {
  const elements = cuaTree(state('- AXWindow "Fixture"\n  - [3] AXTextField valueWritable=true = "private field contents"'))
  assert.equal(identityElement(elements, '3'), undefined)
  assert.equal(JSON.stringify(elements).includes('private field contents'), false)
})

test('partial, diff, duplicate, disabled and ambiguous trees cannot yield replay addresses', () => {
  assert.equal(cuaTree({ ...state('- [0] AXButton "Preview"'), truncated: true }), undefined)
  assert.equal(cuaTree(state('[One child could not be read.]')), undefined)
  assert.equal(cuaTree({ truncated: false, tree: '~\t3 AXButton "Preview"' }), undefined)
  assert.equal(cuaTree(state('- [0] AXButton "Preview"\n- [0] AXButton "Other"')), undefined)
  assert.equal(identityElement(cuaTree(state('- [0] AXButton disabled "Preview"')), '0'), undefined)
  assert.equal(identityElement(cuaTree(state('- [0] AXButton "Preview"\n- [1] AXButton "Preview"')), '0'), undefined)
})

test('MoMo helper opaque element IDs retain actual field focus and quoted labels', () => {
  const elements = cuaTree(state('- [e1] AXWindow "Fixture"\n  - [e2] AXGroup "Form"\n    - [e3] AXTextField focused valueWritable=true "Message" = ""\n    - [e4] AXButton disabled "Preview"'))
  assert.ok(elements)
  assert.deepEqual(identityElement(elements, 'e3').identity, { role: 'AXTextField', label: 'Message', path: ['AXGroup:Form'] })
  assert.equal(elements.find(element => element.element_token === 'e3').focused, true)
  assert.equal(elements.find(element => element.element_token === 'e3').empty, true)
  assert.equal(identityElement(elements, 'e4'), undefined)
  assert.equal(cuaTree(state('- [e1] AXWindow "Fixture"\n  - [e1] AXButton "Preview"')), undefined)
})

test('authorization hashes do not replace application bundle identity', () => {
  assert.deepEqual(appIdentity({ bundleId: 'org.momo.WorkflowFixture', authorization: { id: 'opaque-permission-hash' }, name: 'Fixture' }), { bundleId: 'org.momo.WorkflowFixture', name: 'Fixture' })
})

test('quoted labels and values cannot impersonate focus or disabled metadata', () => {
  const labelled = cuaTree(state('- [e1] AXWindow "Fixture"\n  - [e2] AXTextField "Message focused here" = ""'))
  assert.equal(labelled[1].focused, false)
  const valued = cuaTree(state('- [e1] AXWindow "Fixture"\n  - [e2] AXTextField "Message" = "not focused now"'))
  assert.equal(valued[1].focused, false)
  const actual = cuaTree(state('- [e1] AXWindow "Fixture"\n  - [e2] AXTextField focused valueWritable=true "Message disabled here" = ""'))
  assert.equal(actual[1].focused, true)
  assert.equal(actual[1].disabled, false)
  assert.ok(identityElement(actual, 'e2'))
})
