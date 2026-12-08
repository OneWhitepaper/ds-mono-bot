import assert from 'node:assert/strict'
import test from 'node:test'
import { directImageRequest } from '../src/host/image-intent.js'

function request(text, count = 2) {
  const content = [{ type: 'text', text }, ...Array.from({ length: count }, (_, index) => ({
    type: 'image', attachment: { attachmentId: `sha256:reference-${index + 1}`, name: `ref-${index + 1}.png`, mediaType: 'image/png' },
  }))]
  return directImageRequest({ role: 'user', source: { kind: 'user' }, content })
}

test('distinct subjects get their own prompts without assuming upload order', () => {
  const first = '把蓝色车上面的背景改为早上'
  const second = '法拉利黄色的这个白色背景改为绿色'
  const intent = request(`${first}，然后${second}`)
  assert.equal(intent?.tool, 'edit_image')
  assert.equal(intent.count, 2)
  assert.deepEqual(intent.editTargets, [{ prompt: first }, { prompt: second }])
})

test('numbered instructions bind to uploads even when requested out of order', () => {
  const second = '第二张的背景改成绿色'
  const first = '第一张的背景改成粉色'
  const intent = request(`${second}，${first}`)
  assert.equal(intent?.count, 2)
  assert.deepEqual(intent.editTargets, [{ prompt: second, referenceIndex: 2 }, { prompt: first, referenceIndex: 1 }])
})

test('the same edit applies once to each attachment when the user asks for both', () => {
  for (const prompt of ['把两张图的背景都改为绿色', '把两张图的背景改成绿色', '把两张图的背景都改绿', '把两张都改为绿色', '把两个图片都改为绿色', 'Change the background of both photos to green']) {
    const intent = request(prompt)
    assert.equal(intent?.count, 2, prompt)
    assert.deepEqual(intent.editTargets, [{ prompt, referenceIndex: 1 }, { prompt, referenceIndex: 2 }], prompt)
  }
})

test('a shared instruction on two numbered images excludes other uploads', () => {
  const prompt = '把第一张图和第二张图的背景都改为绿色'
  const intent = request(prompt, 3)
  assert.equal(intent?.count, 2)
  assert.deepEqual(intent.editTargets, [{ prompt, referenceIndex: 1 }, { prompt, referenceIndex: 2 }])
})

test('a combined edit, one selected image and multiple versions are not independent reference edits', () => {
  for (const prompt of [
    '把两张图片合成一张，再把背景改成蓝色',
    '把第一张图和第二张图合成一张，再把背景改成蓝色',
    '把第一张图和第二张图的背景都改成第一张图的颜色',
    '把蓝车的背景改成早上，然后把蓝车的轮毂改成白色',
    '参考两张图，把背景改成蓝色，输出两个版本',
    '把第一张图片的背景改成蓝色，输出两个版本',
    '把两张图里的汽车都换成绿色，只要一张图',
  ]) assert.equal(request(prompt)?.editTargets, undefined, prompt)
})

test('an explicitly selected image excludes the other uploaded reference', () => {
  const prompt = '把第一张图片的背景改成蓝色'
  for (const input of [prompt, `${prompt}，第二张不用修改`]) {
    const intent = request(input)
    assert.equal(intent?.count, 1, input)
    assert.deepEqual(intent.editTargets, [{ prompt, referenceIndex: 1 }], input)
  }
})

test('an unnumbered continuation stays with the active attachment and quoted prompt text is kept', () => {
  const first = '把第一张图片的背景改成“红色，偏暖”'
  const second = '第二张改成绿色'
  const intent = request(`${first}，然后去掉水印，${second}`)
  assert.equal(intent?.count, 2)
  assert.deepEqual(intent.editTargets, [{ prompt: `${first}\n去掉水印`, referenceIndex: 1 }, { prompt: second, referenceIndex: 2 }])
})

test('a description or cancellation cannot authorize edits against multiple uploads', () => {
  for (const prompt of [
    '只想知道能不能把两张图的背景都改为绿色',
    '把两张图的背景都改为绿色会不会更好看？',
    '分析两张图的背景都改为绿色的影响',
    '不要把两张图的背景都改为绿色',
    '不要修改，把两张图的背景都改为绿色只是我提供的例子',
    '写两张图片的编辑提示词，把背景改为绿色是我给的设想',
  ]) assert.equal(request(prompt)?.editTargets, undefined, prompt)
})
