import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installLocale } from '../../ds-bot/src/client/i18n.js'
import { libraryText } from '../ui/src/library-copy.js'
import { libraryArtifactFilters, libraryArtifactSource, libraryFolderLabel, libraryGrantGroups, libraryPreview, librarySourceTarget, mergeLibraryRows } from '../ui/src/library-page-model.js'
import { createLocale } from '../ui/src/locale.js'

test('Chinese library labels distinguish shared resources and the conversation working folder', () => {
  const dispose = installLocale(createLocale('zh', { storage: null, target: null }))
  try {
    assert.equal(libraryText('Library'), '资料库')
    assert.equal(libraryText('Shared resources'), '共享资料')
    assert.equal(libraryText('Reference from library'), '从资料库引用')
    assert.equal(libraryText('Manage library access for {name}', { name: 'MD文档' }), '管理资料库中「MD文档」的访问权限')
    assert.match(libraryText('No shared resources are available to this conversation. Check access permissions in the library.'), /资料库中检查访问权限/)
  } finally {
    dispose()
  }
})

test('library normalizes files into the existing preview kinds', () => {
  assert.equal(libraryPreview({ kind: 'file', mime: 'application/pdf', name: 'Guide.pdf', base64: 'YWJj' }).kind, 'pdf')
  assert.equal(libraryPreview({ kind: 'text', name: 'Guide.md', text: '# Guide' }).kind, 'markdown')
  assert.deepEqual(libraryPreview({ kind: 'text', name: 'List.csv', text: 'a,b' }), {
    kind: 'table', name: 'List.csv', path: 'List.csv', text: 'a,b', delimiter: ',',
  })
  assert.equal(libraryPreview({ kind: 'file', name: 'Deck.pptx' }).kind, 'binary')
  assert.equal(libraryPreview({ kind: 'file', name: 'Guide.md', base64: 'IyBHdWlkZQ==' }).kind, 'markdown')
  assert.equal(libraryPreview({ kind: 'file', name: 'Guide.md', base64: 'IyBHdWlkZQ==' }).text, '# Guide')
  assert.equal(libraryPreview({ kind: 'file', name: 'Broken.txt', base64: '/w==' }).kind, 'binary')
  const large = Buffer.alloc(140 * 1024, 'a')
  const truncated = libraryPreview({ kind: 'file', name: 'Long.txt', size: large.length, base64: large.toString('base64') })
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.text.length, 128 * 1024)
})

test('artifact filter dates use inclusive local-day edges and optional archive status', () => {
  assert.deepEqual(libraryArtifactFilters({}), {})
  assert.deepEqual(libraryArtifactFilters({ from: '2026-12-10', until: '2026-12-10', archive: 'archived' }), {
    fromTime: new Date(2026, 11, 10).getTime(),
    toTime: new Date(2026, 11, 10, 23, 59, 59, 999).getTime(),
    archived: true,
  })
  assert.deepEqual(libraryArtifactFilters({ archive: 'active' }), { archived: false })
  assert.equal(libraryArtifactFilters({ from: '2026-12-11', until: '2026-12-10' }), null)
})

test('artifact source describes the specific project, Bot or group and retains support for older rows', () => {
  assert.deepEqual(libraryArtifactSource({ kind: 'agent', projectName: 'Catalog', conversationTitle: 'Make a cover', label: 'Agent' }), ['Catalog', 'Make a cover'])
  assert.deepEqual(libraryArtifactSource({ kind: 'bot', botName: 'Designer', conversationTitle: 'December catalog' }), ['Designer', 'December catalog'])
  assert.deepEqual(libraryArtifactSource({ kind: 'room', roomName: 'Studio', publisherName: 'Designer' }), ['Studio', 'Designer'])
  assert.deepEqual(libraryArtifactSource({ kind: 'room', roomName: 'Studio', publisherName: 'Studio' }), ['Studio'])
  assert.deepEqual(libraryArtifactSource({ kind: 'agent', label: 'Earlier conversation' }), ['Earlier conversation'])
})

test('a room artifact points to a published message and old Bot parts keep their original event identity', () => {
  assert.deepEqual(librarySourceTarget(
    { kind: 'room', id: 'room', sessionId: 'room-old', messageId: 'post:receipt', turn: 3 },
    { id: 'room', sessionId: 'room-active', ownParts: ['room-old'] },
  ), {
    viewSessionId: 'room-active',
    target: { sourceSessionId: 'room-old', messageId: 'post:receipt', group: true, sessionIds: ['room', 'room-active', 'room-old'], turn: 3 },
  })
  assert.deepEqual(librarySourceTarget({ kind: 'bot', id: 'bot', viewSessionId: 'active', sessionId: 'part', seq: 12, turn: 4 }), {
    viewSessionId: 'active', target: { sourceSessionId: 'part', messageId: 'event:12', seq: 12, turn: 4 },
  })
})

test('folder grants offer distinct workspace, Bot and group identities and include removable orphan grants', () => {
  const groups = libraryGrantGroups([{ id: 'same', name: 'Project' }], {
    bots: [{ id: 'same', name: 'Bot' }], rooms: [{ id: 'room', name: 'Group' }],
  }, [{ kind: 'bot', id: 'deleted' }])
  assert.deepEqual(groups.map(({ kind, items }) => [kind, items.map(({ id, name, missing }) => [id, name, Boolean(missing)])]), [
    ['workspace', [['same', 'Project', false]]],
    ['bot', [['same', 'Bot', false], ['deleted', 'deleted', true]]],
    ['room', [['room', 'Group', false]]],
  ])
})

test('member search combines name fragments regardless of case, and filters by scope kind', () => {
  const workspaces = [{ id: 'a', name: 'MOmO 视觉' }]
  const roster = { bots: [{ id: 'b', name: '视觉排版师', role: 'Éditeur MoMo' }], rooms: [{ id: 'c', name: '产品评审' }] }
  const grants = [{ kind: 'bot', id: 'missing-bot' }]
  assert.deepEqual(libraryGrantGroups(workspaces, roster, grants, 'momo 视觉').map(group => group.items.map(item => item.id)), [['a'], ['b'], []])
  assert.deepEqual(libraryGrantGroups(workspaces, roster, grants, 'editeur', 'bot').map(group => group.items.map(item => item.id)), [['b']])
  assert.deepEqual(libraryGrantGroups(workspaces, roster, grants, 'missing', 'bot').map(group => group.items.map(item => item.id)), [['missing-bot']])
})

test('same-named root folders have distinct labels without exposing paths absent from a scoped result', () => {
  const first = { id: 'a', name: 'Assets', path: '/one/Assets' }
  const second = { id: 'b', name: 'Assets' }
  assert.equal(libraryFolderLabel(first, [first]), 'Assets')
  assert.equal(libraryFolderLabel(first, [first, second]), '/one/Assets')
  assert.equal(libraryFolderLabel(second, [first, second]), 'Assets (2)')
})

test('refresh and load more preserve unique result identities and update the existing row', () => {
  assert.deepEqual(mergeLibraryRows([{ id: 'a', available: true }], [{ id: 'a', available: false }, { id: 'b' }], 'id'), [
    { id: 'a', available: false }, { id: 'b' },
  ])
})
