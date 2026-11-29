import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { DICTIONARY } from '../src/client/i18n.js'
import { themesOf } from '../src/client/themes.js'
import { MOMO_ACCENT, MOMO_MARK_PATH, MOMO_MARK_VIEWBOX, MOMO_REPO_URL } from '../src/shared/brand.js'

const react = {
  createContext: value => ({ value }),
  useContext: context => context.value,
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
}
async function componentModule(name) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(`../src/client/${name}.js`, import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom'],
  })
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports,
    require: id => {
      if (id === 'react') return react
      if (id === 'react-dom') return {}
      throw new Error(`Unexpected dependency: ${id}`)
    },
  })
  return module.exports
}

function nodes(tree) {
  return (Array.isArray(tree) ? tree : [tree]).flatMap(node => (
    node !== null && typeof node === 'object' ? [node, ...nodes(node.children ?? [])] : []
  ))
}

test('the private distribution has no telemetry consent prompt or enable controls', async () => {
  const { PrivacyPage, TelemetryNotice } = await componentModule('privacy-page')
  const unexpected = () => { throw new Error('The privacy page must not enable collection') }
  assert.equal(TelemetryNotice({ actions: { telemetryUpdate: unexpected }, onDone: unexpected }), null)
  const tree = nodes(PrivacyPage({ Section: 'section', Row: 'row', actions: { telemetryUpdate: unexpected } }))
  assert.equal(tree.filter(node => node.type === 'button' || node.type === 'input' || node.props.role === 'dialog').length, 0)
  assert.equal(tree.filter(node => node.type === 'row' && node.props.hint === 'Off').length, 4)
  assert.ok(tree.some(node => node.props.role === 'status' && node.children.includes('Telemetry is disabled in MoMo bot.')))
  assert.equal(tree.find(node => node.type === 'a')?.props.href, `${MOMO_REPO_URL}/blob/main/PRIVACY.md`)
})

test('saved default theme IDs resolve to the MoMo palette and the shared original mark', async () => {
  const defaultTheme = themesOf({}).deepseek
  assert.equal(defaultTheme.label, 'MoMo')
  assert.equal(defaultTheme.light.accent, MOMO_ACCENT)
  assert.equal(defaultTheme.dark.accent, MOMO_ACCENT)
  const { MoMoMark } = await componentModule('brand')
  const mark = MoMoMark({ size: 32 })
  assert.equal(mark.props.viewBox, MOMO_MARK_VIEWBOX)
  assert.equal(mark.children.find(node => node.type === 'path').props.d, MOMO_MARK_PATH)
  assert.equal(mark.children.filter(node => node.type === 'circle').length, 2)
})

test('an opted-in renderer shows its artwork as a decorative image', async () => {
  const { MoMoMark, MoMoArtwork } = await componentModule('brand')
  MoMoArtwork.value = '/assets/momo-cat.png'
  const mark = MoMoMark({ size: 32, className: 'bt-option-agent', state: 'working' })
  assert.equal(mark.type, 'img')
  assert.equal(mark.props.src, '/assets/momo-cat.png')
  assert.equal(mark.props.alt, '')
  assert.equal(mark.props['aria-hidden'], true)
  assert.equal(mark.props.width, 32)
  assert.equal(mark.props.height, 32)
  assert.equal(mark.props.className, 'bt-momo-art bt-option-agent')
  assert.equal(mark.props['data-state'], 'working')
})

test('desktop character artwork shares the live cat rig across brand entry points', async () => {
  const { MoMoMark, MoMoArtwork } = await componentModule('brand')
  MoMoArtwork.value = { shape: 'momo-cat' }
  const mark = MoMoMark({ size: 28, className: 'brand-test', state: 'working' })
  assert.equal(mark.type, 'span')
  assert.equal(mark.props.className, 'bt-momo-art bt-momo-cat brand-test')
  assert.equal(mark.props['aria-hidden'], true)
  assert.equal(mark.props['data-state'], 'working')
  const rig = mark.children[0]
  assert.equal(rig.props.look.shape, 'momo-cat')
  assert.equal(rig.props.size, 28)
  assert.equal(rig.props.state, 'working')
  assert.equal(rig.props.live, true)
  assert.equal(MoMoMark({}).children[0].props.state, 'idle')
})

test('every supported translated interface keeps the MoMo bot product name', () => {
  for (const [locale, dictionary] of Object.entries(DICTIONARY)) {
    assert.equal(dictionary['MoMo bot'], 'MoMo bot', locale)
    assert.ok(Object.hasOwn(dictionary, 'Telemetry is disabled in MoMo bot.'), locale)
    for (const [key, value] of Object.entries(dictionary)) {
      assert.doesNotMatch(`${key}\n${value}`, /DS Bot|DS-Bot|dsbot\.app|Fei-Craft\/DS-Bot/u, `${locale}: ${key}`)
    }
  }
})
