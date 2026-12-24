import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localPreviewHref, openLocalPreviewLink } from '../ui/src/preview-link.js'

test('only HTTP loopback links are eligible for the desktop preview', () => {
  for (const href of ['http://localhost:5173/', 'https://[::1]:8080/', 'http://127.3.2.1:3000/']) {
    assert.equal(localPreviewHref(href), href)
  }
  for (const href of ['http://127.ef.invalid/', 'file:///localhost/', 'http://localhost.example.net/',
    'https://username@localhost:3000/', 'https://192.168.1.2:3000/', '/relative', 'http://public.example/']) {
    assert.equal(localPreviewHref(href), null)
  }
})

test('the desktop routes a user click to the owning browser tab', () => {
  const calls = []
  const link = { hasAttribute: () => false, getAttribute: () => 'http://localhost:5173/' }
  const event = {
    nativeEvent: { isTrusted: true }, button: 0, currentTarget: { contains: node => node === link },
    target: { closest: () => link }, preventDefault: () => calls.push('prevent'),
  }
  const actions = {
    browserNewTab: owner => { calls.push(owner); return 'tab' },
    browserNavigate: (tab, url) => calls.push([tab, url]),
  }
  openLocalPreviewLink({ ...event, ctrlKey: true }, 'bot', actions)
  openLocalPreviewLink({ ...event, nativeEvent: { isTrusted: false } }, 'bot', actions)
  assert.deepEqual(calls, [])
  openLocalPreviewLink(event, 'bot', actions)
  assert.deepEqual(calls, ['bot', 'prevent', ['tab', 'http://localhost:5173/']])
})
