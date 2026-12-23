import assert from 'node:assert/strict'
import test from 'node:test'
import { documentsFit, MAX_DOCUMENT_BYTES, readDocument, stageDocuments } from './document-attachments.ts'

test('a known oversized document is rejected before it is read', async () => {
  await assert.rejects(readDocument('large.bin', MAX_DOCUMENT_BYTES + 1, async () => {
    assert.fail('the oversized file should not be read')
  }), /3 MB/)
})

test('the decoded size also limits files without reliable size metadata', async () => {
  await assert.rejects(readDocument('large.bin', undefined, async () => Buffer.alloc(MAX_DOCUMENT_BYTES + 1).toString('base64')), /3 MB/)
  assert.deepEqual(await readDocument('empty.txt', 0, async () => ''), { name: 'empty.txt', bytes: 0, data: '' })
  assert.deepEqual(await readDocument('note.txt', undefined, async () => 'aGk='), { name: 'note.txt', bytes: 2, data: 'aGk=' })
})

test('photos and files both count against the computer staging budget', () => {
  const document = { name: 'chunk.bin', bytes: MAX_DOCUMENT_BYTES, data: '' }
  const documents = Array.from({ length: 20 }, () => document)
  const photo = { data: Buffer.alloc(2_000_000).toString('base64') }
  assert.equal(documentsFit(documents, [photo, photo]), true)
  assert.equal(documentsFit(documents, [photo, photo, photo]), false)
})

test('documents are staged in order before a message can refer to them', async () => {
  let inProgress = false
  const calls: unknown[] = []
  const documents = [
    { name: 'empty.txt', bytes: 0, data: '' },
    { name: 'note.txt', bytes: 2, data: 'aGk=' },
  ]
  const ids = await stageDocuments(async (endpoint, payload) => {
    assert.equal(inProgress, false)
    inProgress = true
    calls.push([endpoint, payload])
    await Promise.resolve()
    inProgress = false
    return { id: `file-${calls.length}` }
  }, documents)
  assert.deepEqual(calls, [
    ['stage-file', { name: 'empty.txt', data: '' }],
    ['stage-file', { name: 'note.txt', data: 'aGk=' }],
  ])
  assert.deepEqual(ids, ['file-1', 'file-2'])
})

test('a missing attachment receipt stops staging', async () => {
  let calls = 0
  const document = { name: 'file.txt', bytes: 1, data: 'YQ==' }
  await assert.rejects(stageDocuments(async () => { calls += 1; return {} }, [document, document]), /did not accept/)
  assert.equal(calls, 1)
})
