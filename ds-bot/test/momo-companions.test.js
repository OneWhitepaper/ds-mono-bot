import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MOMO_COMPANIONS_ART } from '../src/shared/momo-companions-art.js'
import { COMPANION_SHAPES, DEFAULT_SHAPES, MAIN_LOOK, bodyOf, characterMarkup, hasShape, lookOf, maskOf, shapeOf } from '../src/shared/characters.js'
import * as client from '../src/client/characters.js'
import { SHELL_CSS } from '../src/client/styles.js'

test('the companions are characters a Bot can keep, and no Bot gets one on its own', () => {
  assert.deepEqual(COMPANION_SHAPES, ['momo-bunny', 'momo-bear', 'momo-star'])
  assert.deepEqual(COMPANION_SHAPES.map(id => shapeOf(id).label), ['MoMo bunny', 'MoMo bear', 'MoMo star'])
  for (const shape of COMPANION_SHAPES) {
    assert.equal(hasShape(shape), true)
    assert.deepEqual(lookOf({ id: 'b', color: 'blue', avatar: { shape } }), { shape, color: 'blue', image: undefined })
    // Bots without a chosen character keep the one they have, and the Main Bot keeps the cat.
    assert.ok(!DEFAULT_SHAPES.includes(shape), shape)
    assert.notEqual(MAIN_LOOK.shape, shape)
  }
  assert.deepEqual(client.PICKER_SHAPES.slice(0, 4), ['momo-cat', ...COMPANION_SHAPES])
})

test('each companion keeps its plush body, two eyes of their own and its mouth in a self-contained SVG rig', () => {
  const clips = new Set()
  for (const shape of COMPANION_SHAPES) {
    const markup = characterMarkup(shape, 'violet')
    assert.equal((markup.match(/<image\b/g) ?? []).length, 6, shape)
    assert.equal((markup.match(/href="data:image\/webp;base64,/g) ?? []).length, 6, shape)
    assert.equal((markup.match(/class="bt-eye"/g) ?? []).length, 2, shape)
    assert.doesNotMatch(markup, /bt-momo-tail|<mask\b|<script\b|<foreignObject\b|href="(?:file:|https?:|\/)/)
    // The fur keeps its color whatever the Bot's ink is.
    assert.equal(characterMarkup(shape, 'red'), markup)
    for (const [, id] of markup.matchAll(/<clipPath id="(%MASK%[^"]+)"/g)) clips.add(id)
  }
  // Marks replace %MASK% with an id of their own, so the names must differ between characters.
  assert.equal(clips.size, COMPANION_SHAPES.length * 2)
})

test('the mouth travels with the eyes, so a look to the side never runs an eye over it', () => {
  for (const [name, { eyes: [left, right], mouth }] of Object.entries(MOMO_COMPANIONS_ART)) {
    const markup = characterMarkup(`momo-${name}`, 'violet')
    const face = markup.slice(markup.indexOf('<g class="bt-gaze"><g class="bt-eyes">'))
    assert.ok(face.includes(mouth.image), name)
    assert.ok(!face.includes('bt-momo-body'), name)
    // The textures have a soft, clear rim of less than a unit, which may touch the next one.
    assert.ok(left.x + left.width < mouth.x + 1 && mouth.x + mouth.width < right.x + 1, `${name}: the mouth sits between the eyes`)
    for (const part of [left, right, mouth]) {
      assert.ok(part.x > 20 && part.x + part.width < 80 && part.y > 20 && part.y + part.height < 80, `${name}: the face stays on the body when it moves`)
    }
  }
})

test('a companion has a vector silhouette for selection rings and compact masks', () => {
  for (const shape of COMPANION_SHAPES) {
    const silhouette = bodyOf(shapeOf(shape), 'currentColor', true)
    assert.match(silhouette, /<path\b/)
    assert.doesNotMatch(silhouette, /<image\b|bt-eye/)
    const mask = decodeURIComponent(maskOf(shape))
    assert.match(mask, /<path\b/)
    assert.doesNotMatch(mask, /data:image\/webp/)
  }
})

test('petting reaches a plush mark through the sidebar avatar around it, which names no character', () => {
  const rules = SHELL_CSS.split('\n').filter(rule => rule.includes(':hover .bt-mark[data-plush][data-live]'))
  assert.equal(rules.length, 3, 'the lean, the closed eyes and the happy arcs')
  for (const rule of rules) assert.ok(rule.startsWith('body:not([data-bt-motion=quiet]) :is(.bt-row,.bt-tile)>.bt-mark:hover '), rule)
})
