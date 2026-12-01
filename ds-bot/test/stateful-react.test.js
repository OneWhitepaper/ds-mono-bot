import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadClientBundle } from './stateful-react.js'

test('client bundles resolve plugin mention grammar without desktop dependencies beside the source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'momo-client-peers-'))
  try {
    const source = join(dir, 'plugin-references.js')
    writeFileSync(source, readFileSync(new URL('../../app/ui/src/plugin-references.js', import.meta.url), 'utf8'))
    const code = await loadClientBundle(`export { pluginMentionItems, nextPluginMention } from ${JSON.stringify(source.replaceAll('\\', '/'))}`)
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => { throw new Error(`Unexpected external module: ${id}`) })
    const [item] = mod.exports.pluginMentionItems([{ installed: true, name: '@momo/notes', meta: { title: 'Notes' }, enabled: true }])
    assert.equal(item.insertText, '@[Notes](dsh-plugin:@momo/notes) ')
    assert.deepEqual(mod.exports.nextPluginMention(item.insertText), {
      start: 0,
      end: item.insertText.length - 1,
      packageName: '@momo/notes',
      label: 'Notes',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
