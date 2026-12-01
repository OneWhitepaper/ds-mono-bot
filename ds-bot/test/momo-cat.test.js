import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MOMO_CAT_ART } from '../src/client/momo-cat-art.js'
import { bodyOf, characterMarkup, hasShape, lookOf, maskOf, shapeOf } from '../src/client/characters.js'

test('a saved MoMo cat remains selectable without replacing other identities or uploaded photos', () => {
  assert.equal(hasShape('momo-cat'), true)
  assert.equal(shapeOf('momo-cat').label, 'MoMo cat')
  assert.deepEqual(lookOf({ id: 'chief', color: 'violet', avatar: { shape: 'momo-cat' } }), {
    shape: 'momo-cat', color: 'violet', image: undefined,
  })
  const image = 'data:image/png;base64,cGhvdG8='
  assert.deepEqual(lookOf({ id: 'chief', color: 'blue', avatar: { shape: 'whale', image } }), {
    shape: 'whale', color: 'blue', image,
  })
})

test('MoMo cat keeps its plush body and two independent textured eyes in a self-contained SVG rig', () => {
  const markup = characterMarkup('momo-cat', 'violet')
  assert.equal((markup.match(/<image\b/g) ?? []).length, 6)
  assert.equal((markup.match(/class="bt-eye"/g) ?? []).length, 2)
  for (const className of ['bt-b', 'bt-momo-tail', 'bt-gaze', 'bt-eyes', 'bt-eye-happy']) assert.ok(markup.includes(`class="${className}"`), className)
  assert.equal((markup.match(/href="data:image\/webp;base64,/g) ?? []).length, 6)
  assert.doesNotMatch(markup, /<mask\b|<script\b|<foreignObject\b|href="(?:file:|https?:|\/)/)
  // The supplied cream fur and purple face keep their colors when the Bot's text ink changes.
  assert.equal(characterMarkup('momo-cat', 'red'), characterMarkup('momo-cat', 'blue'))
})

test('the plush rig has a vector silhouette for selection rings and compact masks', () => {
  const silhouette = bodyOf(shapeOf('momo-cat'), 'currentColor', true)
  assert.match(silhouette, /<path\b/)
  assert.doesNotMatch(silhouette, /<image\b|bt-eye/)
  const mask = decodeURIComponent(maskOf('momo-cat'))
  assert.match(mask, /<svg\b/)
  assert.match(mask, /<path\b/)
  assert.doesNotMatch(mask, /data:image\/webp/)
})


test('the fur tail pivots behind the body with enough overlap for an independent sway', () => {
  const { tail } = MOMO_CAT_ART
  assert.ok(tail, 'a separately cut out tail texture is required')
  for (const key of ['x', 'y', 'width', 'height', 'pivotX', 'pivotY']) assert.ok(Number.isFinite(tail[key]), key)
  assert.ok(tail.pivotX > tail.x && tail.pivotX < tail.x + tail.width)
  assert.ok(tail.pivotY > tail.y && tail.pivotY < tail.y + tail.height)
  const markup = characterMarkup('momo-cat', 'violet')
  assert.ok(markup.indexOf('class="bt-momo-tail"') < markup.indexOf('class="bt-momo-body"'))
  assert.ok(markup.includes(`<g transform="translate(${tail.pivotX} ${tail.pivotY})"><g class="bt-momo-tail">`))
  assert.ok(tail.width > 20 && tail.height > 20, 'tail retains its full fur tuft behind the body')
})
