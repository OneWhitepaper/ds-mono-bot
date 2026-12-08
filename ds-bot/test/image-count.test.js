import assert from 'node:assert/strict'
import test from 'node:test'
import { requestedImageCount, MAX_IMAGE_OUTPUTS } from '../src/host/image-count.js'
import { directImageRequest } from '../src/host/image-intent.js'

// The intent classifier supplies clauses that actually ask for a new picture.
function count(commands, fragments = []) {
  return requestedImageCount([...commands, ...fragments].join('，'), clause => commands.includes(clause))
}

test('respects the requested number of raster outputs', () => {
  const quantities = [
    ['生成两张跑车图片', 2],
    ['一次性生成两张跑车图', 2],
    ['请帮我一次性生成六张电商商品详情图', 6],
    ['一口气生成三张商品图', 3],
    ['批量生成四张商品图', 4],
    ['生成一系列商品详情图', MAX_IMAGE_OUTPUTS],
    ['生成一组独立的商品图', MAX_IMAGE_OUTPUTS],
    ['生成一套商品海报', MAX_IMAGE_OUTPUTS],
    ['生成一组商品详情页', MAX_IMAGE_OUTPUTS],
    ['请一次画三幅小猫插画', 3],
    ['帮我生成 ４ 张不同的跑车', 4],
    ['Generate two images of a sports car', 2],
    ['Create 3 wide pictures of flowers', 3],
    ['Generate two car photos', 2],
    ['Make a set of four illustrations', 4],
    ['Generate two 16:9 photographs', 2],
    ['Generate twelve images of a cat', MAX_IMAGE_OUTPUTS],
    ['画十一张图', MAX_IMAGE_OUTPUTS],
    ['Generate multiple distinct images of a cat', MAX_IMAGE_OUTPUTS],
    ['Generate zero images of a cat', 0],
    ['生成零张猫咪图', 0],
  ]
  for (const [request, expected] of quantities) assert.equal(count([request]), expected, request)
})

test('keeps subjects, reference counts, and image dimensions out of the paid budget', () => {
  for (const request of [
    '画两只猫', '画一张有两只猫的图片', '生成一张图，里面有两幅油画', '画一张 16:9 的图',
    'Draw two cats', 'Draw two cats on the same image', 'Generate one photo with two cars',
    'Generate an image of two cats', 'Generate a 16:9 image', 'Draw a 1024 x 1536 picture',
    'Generate 1024 x 1536 picture', 'Generate 16 by 9 illustration', 'Create 1024 × 1024 artwork',
    'Generate pictures of cars', 'Generate a new picture from two reference images',
    'Generate a poster with a car and an illustration on the poster',
    '生成一张海报里有一张猫图和一张狗图',
    '生成一组图片提示词', '生成一套说明文案',
    '画两辆跑车', '画三匹马',
  ]) assert.equal(count([request]), 1, request)
  assert.equal(count([], ['把两张参考图合成一个海报']), 1)
  assert.equal(count([], ['Use two reference images to edit this photo']), 1)
  assert.equal(count(['Generate an image of a cat'], ['quote: "Generate ten images"']), 1)
  assert.equal(count(['Generate an image of a cat'], ['Give me five image prompts']), 1)
})

test('counts distinct requested deliverables once even when their details are listed separately', () => {
  assert.equal(count(['生成两张跑车图片'], ['一张雨夜街头的银色跑车', '一张沙漠公路的橙色跑车']), 2)
  assert.equal(count(['生成两张跑车图片'], ['一张雨夜街头的银色跑车', '另一张沙漠公路的橙色跑车']), 2)
  assert.equal(count(['Generate an image of a silver car', 'generate an image of an orange car']), 2)
  assert.equal(count(['生成两张猫咪图', '再画三张狗狗图']), 5)
  assert.equal(count(['生成一张猫图和一张狗图']), 2)
  assert.equal(count(['画一张猫的肖像并制作一张狗的肖像']), 2)
  assert.equal(count(['生成一张猫图'], ['另一张画小狗']), 2)
  assert.equal(count(['Generate one photo of a cat'], ['Another picture of a dog']), 2)
  assert.equal(count(['Generate one photo and one illustration']), 2)
  assert.equal(count(['生成跑车图片'], ['一张银色跑车', '一张橙色跑车']), 2)
  assert.equal(count(['Generate a silver car image and an orange car image']), 2)
  assert.equal(count(['Generate two avatar images and write eight picture descriptions']), 2)
  assert.equal(count(['Generate an image of a cat'], ['One photo essay idea']), 1)
  assert.equal(count(['Generate one cat image and one orange background']), 1)
  assert.equal(count(['生成一张跑车图'], ['里面有一张海报']), 1)
  assert.equal(count(['画一张猫咪图', '再画一张狗狗图'], ['一共一张']), 1)
})

test('uses explicit edit output quantities without counting reference photos', () => {
  assert.equal(count([], ['把这张图的背景分别改成蓝色和橙色', '生成两张图片']), 2)
  assert.equal(count([], ['参考这张图画两张水彩插图']), 2)
  assert.equal(count([], ['把这张猫咪照片改成两个版本', '一个蓝色一个橙色']), 2)
  assert.equal(count([], ['把这两张参考图作为输入', '请给我三个版本']), 3)
  assert.equal(count([], ['Edit the image to have a blue background', 'create four variations']), 4)
})

test('a narrower quantity bounds a visual series without adding subject or reference counts', () => {
  for (const [text, expected] of [
    ['生成一系列商品详情图，只要两张', 2],
    ['生成一组商品详情图，先给我一张', 1],
    ['生成一套商品详情页，本次只需要两张', 2],
    ['生成多张商品图，最多三张', 3],
    ['生成四张商品图，不要超过两张', 2],
    ['生成一张商品图，最多两张', 1],
    ['生成三张商品图，只要两张参考图', 3],
    ['画两辆跑车，最多两张', 1],
    ['生成一系列商品图，只要两张，然后只要一张', 1],
  ]) assert.equal(directImageRequest({ source: { kind: 'user' }, content: [{ type: 'text', text }] })?.count, expected, text)
})


test('capability questions cannot increase the budget of a concrete request in the same message', () => {
  const cases = [
    ['你可以生成两张图片吗？请帮我画一张小黄花的插图。', 1],
    ['Can you generate two images? Please draw one picture of a yellow flower.', 1],
    ['Could you generate images in one go? Create two images of a yellow flower.', 2],
    ['Could you create two pictures of a yellow flower?', 2],
    ['你可以生成两张图片吗？把这张图的背景改为蓝色。', 1, true],
    ['把这张图的背景改为蓝色，生成两张图片。', 2, true],
  ]
  for (const [text, expected, edit] of cases) {
    const content = [{ type: 'text', text }]
    if (edit) content.push({ type: 'image', attachment: { attachmentId: 'reference-image' } })
    assert.equal(directImageRequest({ source: { kind: 'user' }, content })?.count, expected, text)
  }
})
