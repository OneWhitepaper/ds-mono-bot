import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installMediaPermissions } from '../src/media-permissions.mjs'

const HOST = 'http://127.0.0.1:34821'
const page = url => ({ url, mainFrame: { url }, isDestroyed: () => false })

function fixture({ platform = 'darwin', geolocationDisabled = false, requestCamera } = {}) {
  let origin = HOST
  const contents = page(`${HOST}/chat`)
  let currentWindow = contents
  let status = 'not-determined'
  let check, request, answer
  const asks = []
  installMediaPermissions({
    storage: {
      setPermissionCheckHandler: handler => { check = handler },
      setPermissionRequestHandler: handler => { request = handler },
    },
    appOrigin: () => origin,
    windowContents: () => currentWindow,
    platform,
    geolocationDisabled,
    requestCamera,
    systemPreferences: {
      getMediaAccessStatus: kind => { assert.equal(kind, requestCamera ? 'camera' : 'microphone'); return status },
      askForMediaAccess: kind => { asks.push(kind); return new Promise((resolve, reject) => { answer = { resolve, reject } }) },
    },
  })
  const details = { isMainFrame: true, requestingUrl: contents.mainFrame.url, securityOrigin: `${HOST}/` }
  return {
    contents, details, asks,
    check: (options = {}) => check(options.contents === null ? null : options.contents ?? contents,
      options.permission ?? 'media', options.origin ?? HOST, { mediaType: 'audio', ...details, ...options.details }),
    request: (options = {}) => new Promise(resolve => {
      request(options.contents ?? contents, options.permission ?? 'media', resolve, { mediaTypes: ['audio'], ...details, ...options.details })
    }),
    setStatus: value => { status = value },
    setOrigin: value => { origin = value },
    setWindow: value => { currentWindow = value },
    allow: granted => { status = granted ? 'granted' : 'denied'; answer.resolve(granted) },
    fail: () => { answer.reject(new Error('native request failed')) },
  }
}

test('only a trusted microphone request asks macOS once, and pending requests wait for consent', async () => {
  const f = fixture()
  assert.equal(f.check(), false)
  assert.deepEqual(f.asks, [])
  const first = f.request()
  const second = f.request()
  assert.deepEqual(f.asks, ['microphone'])
  f.allow(true)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(f.check(), true)
  assert.equal(f.check({ details: { securityOrigin: undefined, embeddingOrigin: HOST } }), true)
  assert.equal(await f.request(), true)
  assert.deepEqual(f.asks, ['microphone'])
})

test('camera, screen capture and untrusted pages never obtain permissions or prompt macOS', async () => {
  const f = fixture()
  const cases = [
    { contents: page(`${HOST}/chat`) },
    { details: { isMainFrame: false } },
    { details: { isMainFrame: undefined } },
    { details: { requestingUrl: undefined } },
    { details: { requestingUrl: `${HOST}9/chat` } },
    { details: { requestingUrl: `blob:${HOST}/fixture` } },
    { details: { requestingUrl: `${HOST}/elsewhere` } },
    { details: { securityOrigin: 'http://127.0.0.1:9000' } },
    { details: { embeddingOrigin: 'https://outside.example/' } },
  ]
  for (const options of cases) assert.equal(await f.request(options), false)
  assert.equal(await f.request({ details: { securityOrigin: undefined } }), false)
  for (const mediaTypes of [undefined, { length: 1, 0: 'audio' }, [], ['video'], ['audio', 'video'], ['unknown']]) {
    assert.equal(await f.request({ details: { mediaTypes } }), false)
  }
  assert.equal(await f.request({ permission: 'display-capture' }), false)
  f.setStatus('granted')
  for (const options of cases) assert.equal(f.check(options), false)
  assert.equal(f.check({ contents: null }), false)
  assert.equal(f.check({ origin: 'http://127.0.0.1:9000' }), false)
  for (const mediaType of [undefined, 'unknown', 'video']) assert.equal(f.check({ details: { mediaType } }), false)
  assert.equal(f.check({ permission: 'display-capture' }), false)
  f.setStatus('not-determined')
  f.contents.isDestroyed = () => true
  assert.equal(f.check(), false)
  assert.equal(await f.request(), false)
  f.contents.isDestroyed = () => false
  f.setOrigin(undefined)
  assert.equal(f.check(), false)
  assert.equal(await f.request(), false)
  assert.deepEqual(f.asks, [])
})

test('Toonflow requests one camera grant for a visible local frame and rechecks it after the prompt', async t => {
  const details = { mediaTypes: ['video'] }
  const consent = Promise.withResolvers()
  let prompts = 0
  const f = fixture({ requestCamera: () => { prompts++; return consent.promise } })
  assert.equal(f.check({ details: { mediaType: 'video' } }), false)
  assert.equal(await f.request({ details: { ...details, isMainFrame: false } }), false)
  assert.equal(await f.request({ details: { ...details, securityOrigin: 'https://example.org/' } }), false)
  assert.equal(await f.request({ details: { mediaTypes: ['audio', 'video'] } }), false)
  assert.equal(prompts, 0)
  const pending = f.request({ details })
  assert.equal(await f.request({ details }), false)
  assert.equal(prompts, 1)
  assert.deepEqual(f.asks, [])
  consent.resolve(true)
  await t.waitFor(() => assert.deepEqual(f.asks, ['camera']))
  f.setWindow(undefined)
  f.allow(true)
  assert.equal(await pending, false)
  f.setWindow(f.contents)
  assert.equal(await f.request({ details }), true)
  assert.equal(prompts, 2)
  for (const granted of [false, true]) {
    const windows = fixture({ platform: 'win32', requestCamera: async () => granted })
    assert.equal(await windows.request({ details }), granted)
    assert.deepEqual(windows.asks, [])
  }
})

test('native denials and errors do not grant access, even after navigation or replacement', async () => {
  for (const status of ['denied', 'restricted', 'unknown']) {
    const f = fixture()
    f.setStatus(status)
    assert.equal(f.check(), false)
    assert.equal(await f.request(), false)
    assert.deepEqual(f.asks, [])
  }
  const refused = fixture()
  const first = refused.request()
  refused.allow(false)
  assert.equal(await first, false)
  assert.equal(await refused.request(), false)
  assert.deepEqual(refused.asks, ['microphone'])

  const broken = fixture()
  const failed = broken.request()
  broken.fail()
  assert.equal(await failed, false)

  const navigated = fixture()
  const pending = navigated.request()
  navigated.contents.mainFrame = { url: 'https://outside.example/' }
  navigated.allow(true)
  assert.equal(await pending, false)

  const replaced = fixture()
  const oldWindow = replaced.request()
  replaced.setWindow(page(`${HOST}/chat`))
  replaced.allow(true)
  assert.equal(await oldWindow, false)
})

test('other platforms retain the OS audio path and the session keeps its non-media defaults', async () => {
  for (const platform of ['linux', 'win32']) {
    const f = fixture({ platform })
    assert.equal(f.check(), true)
    assert.equal(await f.request(), true)
    assert.equal(await f.request({ details: { mediaTypes: ['video'] } }), false)
    assert.deepEqual(f.asks, [])
  }
  const f = fixture({ geolocationDisabled: true })
  const contents = page('https://other.example/')
  for (const permission of ['notifications', 'clipboard-read', 'openExternal', 'fullscreen']) {
    assert.equal(f.check({ contents, permission }), true)
    assert.equal(await f.request({ contents, permission }), true)
  }
  assert.equal(f.check({ permission: 'deprecated-sync-clipboard-read' }), false)
  assert.equal(f.check({ permission: 'geolocation' }), false)
  assert.equal(await f.request({ permission: 'geolocation' }), false)
  assert.deepEqual(f.asks, [])
})
