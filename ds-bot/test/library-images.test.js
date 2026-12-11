import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createLibrary, LIBRARY_REQUEST_PREFIX } from '../src/host/library.js'
import { createLibraryFolders } from '../src/host/library-folders.js'
import { pendingLibraryReferences } from '../src/host/library-pending.js'
import { attachReference } from '../src/host/turns.js'

const vision = { provider: 'fake', model: 'vision' }
const text = { provider: 'fake', model: 'text' }
const local = { localUI: true }
const modelRef = value => value.provider + '/' + value.model
const raster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHnRFWHRDb21tZW50AE1vTW8gZGVza3RvcCByZWZlcmVuY2XIS98NAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=', 'base64')
const imageBlocks = messages => messages.flatMap(message => message.content).filter(block => block.type === 'image')
const agent = id => ({ session: { id } })
const requestId = name => LIBRARY_REQUEST_PREFIX + name
const user = (id, ordinaryImages = []) => ({
  role: 'user',
  source: { kind: 'user', rpcId: id },
  content: [{ type: 'text', text: 'Use the image.' }, ...ordinaryImages],
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'momo-library-images-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'library')
  await mkdir(root)
  await writeFile(join(root, 'Image.png'), raster)
  const bots = {
    chief: { id: 'chief', sessionId: 'direct', model: modelRef(vision) },
    other: { id: 'other', sessionId: 'other-direct', model: modelRef(text) },
  }
  const room = { id: 'room', sessionId: 'relay', members: ['chief', 'other'], sessions: { chief: 'member', other: 'other-member' } }
  const otherRoom = { id: 'other-room', sessionId: 'other-relay', members: ['chief'], sessions: { chief: 'outside' } }
  const rooms = { room, [otherRoom.id]: otherRoom }
  const stored = []
  const selections = new Map([['direct', vision], ['other-direct', text], ['solo', vision]])
  const attachments = {
    imageLimits: { maxImagesPerMessage: 2, maxMessageImageBytes: 1000, maxImageBytes: 750 },
    async saveImages(images) {
      stored.push(...images)
      return images.map(image => ({ attachmentId: 'sha256:rendered', name: image.name, mediaType: image.mediaType }))
    },
  }
  const rt = {
    home: dir,
    state: { bots, rooms },
    ctx: {
      workspaceRegistry: { list: () => [{ id: 'project', sessionIds: ['solo'] }] },
      get: key => key === 'attachments' ? attachments : key === 'agents' ? {
        get: id => ({ model: { current: () => selections.get(id) } }),
      } : undefined,
    },
    readsImages: async (provider, model) => provider === vision.provider && model === vision.model,
    botOf: id => bots[id],
    roomOf: id => Object.values(rooms).find(room => room.id === id || room.sessionId === id),
    sessionOfRoom: room => room.sessionId,
    chatOwners: new Map([['direct', 'chief'], ['other-direct', 'other']]),
    groupOwners: new Map([
      ['member', { botId: 'chief', roomId: room.id }],
      ['other-member', { botId: 'other', roomId: room.id }],
      ['outside', { botId: 'chief', roomId: otherRoom.id }],
    ]),
    agentOf: () => ({ sessions: ['solo'] }),
    load: async () => {},
  }
  const grants = [
    { kind: 'bot', id: 'chief' }, { kind: 'bot', id: 'other' }, { kind: 'workspace', id: 'project' },
    { kind: 'room', id: room.id }, { kind: 'room', id: otherRoom.id },
  ]
  const pendingPath = join(dir, 'pending.json')
  const pending = () => pendingLibraryReferences(pendingPath)
  const folders = createLibraryFolders(rt)
  t.after(() => folders.dispose())
  const boot = () => createLibrary(rt, { folders, artifacts: {}, pending: pending() })
  const library = boot()
  await library.endpoint('configure', { path: root }, undefined, local)
  const grant = value => library.endpoint('configure', { grants: value }, undefined, local)
  await grant(grants)
  const open = (sessionId, name = 'stage-reference') => library.endpoint(name, { sessionId, path: 'Image.png' }, undefined, local)
  const enqueue = async (sessionId, id, photos = []) => {
    const { path, revision } = await open(sessionId)
    await library.prepareReferences(await library.uiScope(sessionId), sessionId, id, [{ path, revision }], photos)
    return { path, revision }
  }
  return { library, boot, pending, pendingPath, grant, grants, enqueue, open, root, room, stored, selections, attachments }
}

test('active Bot and Agent selections control the picture picker and sending, independently of file format', async t => {
  const { library, enqueue, open, selections } = await fixture(t)
  assert.deepEqual(await open('direct', 'reference-capabilities'), { image: true, group: false })
  assert.deepEqual(await open('other-direct', 'reference-capabilities'), { image: false, group: false })
  assert.deepEqual(await open('solo', 'reference-capabilities'), { image: true, group: false })
  assert.deepEqual(await open('room', 'reference-capabilities'), { image: true, group: true })
  await assert.rejects(open('other-direct'), /current model cannot receive images/)

  const { path, revision } = await open('direct')
  selections.set('direct', text)
  await assert.rejects(library.prepareReferences(await library.uiScope('direct'), 'direct', requestId('switched'), [{ path, revision }]),
    /current model cannot receive images/)
  await assert.rejects(enqueue('solo', requestId('over-limit'), [{ type: 'image', data: raster.toString('base64') },
    { type: 'image', data: raster.toString('base64') }]), /image limits/)
})

test('queued pictures retain metadata only and revalidate grants, revisions and the actual model at ingestion', async t => {
  const { boot, enqueue, pendingPath, grant, grants, root, stored, attachments } = await fixture(t)
  const id = requestId('deferred')
  const ordinary = { type: 'image', attachment: { attachmentId: 'sha256:ordinary', name: 'ordinary.png' } }
  const message = user(id, [ordinary])
  await enqueue('direct', id)
  const metadata = await readFile(pendingPath, 'utf8')
  assert.match(metadata, /Image\.png/)
  assert.ok(!metadata.includes(raster.toString('base64')))
  assert.equal(stored.length, 0)
  const library = boot()

  await grant(grants.filter(entry => entry.kind !== 'bot'))
  assert.deepEqual(imageBlocks(await library.referenceMessages(agent('direct'), [message], vision)), [ordinary])
  assert.equal(stored.length, 0)
  await grant(grants)
  const unavailable = await library.referenceMessages(agent('direct'), [message], text)
  assert.match(unavailable[1].content[0].text, /current model cannot receive images/)
  assert.deepEqual(imageBlocks(unavailable), [ordinary])
  const delivered = await library.referenceMessages(agent('direct'), [message], vision)
  assert.equal(delivered[0], message)
  assert.deepEqual(imageBlocks(delivered).map(block => block.attachment.name), ['ordinary.png', 'Image.png'])
  assert.deepEqual(stored[0].data, raster)

  const duringStorage = attachments.saveImages
  attachments.saveImages = async images => {
    const result = await duringStorage(images)
    await grant(grants.filter(entry => entry.kind !== 'bot'))
    return result
  }
  assert.deepEqual(imageBlocks(await library.referenceMessages(agent('direct'), [message], vision)), [ordinary])
  attachments.saveImages = duringStorage
  await grant(grants)
  await writeFile(join(root, 'Image.png'), Buffer.concat([raster, raster]))
  assert.deepEqual(imageBlocks(await library.referenceMessages(agent('direct'), [message], vision)), [ordinary])
  assert.equal(stored.length, 2)
})

test('a group relay forwards metadata only and each recipient independently rechecks grant and vision', async t => {
  const { library, enqueue, grant, grants, room, stored } = await fixture(t)
  const id = requestId('group')
  await enqueue('relay', id)
  const parts = await library.referenceMessages(agent('relay'), [user(id)], vision)
  assert.deepEqual(imageBlocks(parts), [])
  assert.equal(stored.length, 0)
  const post = { userRequestId: id }
  attachReference([post], parts[1].source, parts[1].content[0].text, 'relay')
  const receiver = {
    role: 'user',
    source: { kind: 'bot', role: 'room', roomId: room.id, libraryImages: [post.references[0].libraryImage] },
    content: [{ type: 'text', text: 'Group message' }],
  }
  assert.deepEqual(await library.referenceMessages(agent('outside'), [receiver], vision), [receiver])
  assert.deepEqual(imageBlocks(await library.referenceMessages(agent('other-member'), [receiver], text)), [])
  await grant(grants.filter(entry => entry.id !== room.id))
  assert.deepEqual(imageBlocks(await library.referenceMessages(agent('member'), [receiver], vision)), [])
  assert.equal(stored.length, 0)
  await grant(grants)
  const ready = await library.referenceMessages(agent('member'), [receiver], vision)
  assert.equal(ready[1].source.libraryRoomSessionId, 'relay')
  assert.equal(imageBlocks(ready).length, 1)
  assert.deepEqual(stored[0].data, raster)
  room.members = ['other']
  assert.deepEqual(await library.referenceMessages(agent('member'), [receiver], vision), [receiver])
})

test('revoking one shared folder leaves already selected images from another granted folder available', async t => {
  const { library, root, stored, attachments } = await fixture(t)
  const otherRoot = join(dirname(root), 'archive')
  await mkdir(otherRoot)
  await writeFile(join(otherRoot, 'Image.png'), raster)
  const localRequest = (name, body) => library.endpoint(name, body, undefined, local)
  const { folders: [first, second] } = await localRequest('configure', { paths: [otherRoot] })
  const bot = { kind: 'bot', id: 'chief' }
  await localRequest('configure', { folderId: second.id, grants: [bot] })
  const refs = await Promise.all([first, second].map(folder => localRequest('stage-reference', {
    sessionId: 'direct', folderId: folder.id, path: 'Image.png',
  })))
  const id = requestId('multi-root-images')
  await library.prepareReferences(bot, 'direct', id, refs)
  const saveImages = attachments.saveImages
  attachments.saveImages = async images => {
    const result = await saveImages(images)
    await localRequest('configure', { folderId: second.id, grants: [] })
    return result
  }

  const messages = await library.referenceMessages(agent('direct'), [user(id)], vision)
  assert.equal(stored.length, 2)
  assert.equal(imageBlocks(messages).length, 1)
  assert.match(messages[1].content[0].text, new RegExp(first.name))
  assert.doesNotMatch(messages[1].content[0].text, new RegExp(second.name))
  assert.match(messages[1].content[0].text, /unavailable/)
  const next = await library.referenceMessages(agent('direct'), [user(id)], vision)
  assert.equal(stored.length, 3)
  assert.equal(imageBlocks(next).length, 1)
})

test('existing queued references move earlier native library attachments behind current authorization', async t => {
  const { boot, pending, open, grant, grants } = await fixture(t)
  const id = requestId('legacy')
  const { path, revision } = await open('direct')
  await pending().put('direct', id, {
    scope: { kind: 'bot', id: 'chief' }, text: [], labels: ['Image.png'], refs: [{ path, revision }],
  })
  const ordinary = { type: 'image', attachment: { attachmentId: 'sha256:ordinary', name: 'ordinary.png' } }
  const earlierLibraryImage = { type: 'image', attachment: { attachmentId: 'sha256:legacy', name: 'Image.png' } }
  await grant(grants.filter(entry => entry.kind !== 'bot'))
  const messages = await boot().referenceMessages(agent('direct'), [user(id, [ordinary, earlierLibraryImage])], vision)
  assert.deepEqual(imageBlocks(messages), [ordinary])
})
