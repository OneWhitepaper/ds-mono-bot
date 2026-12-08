import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imageApiUrls, requestImage } from '../src/host/image-provider.js'

const baseUrl = 'https://images.example.test/v1'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const pngInput = { bytes: png, mediaType: 'image/png' }
const inputs = { model: 'image-model', key: 'synthetic-image-key', prompt: 'Make the background yellow' }
const answer = () => Response.json({ data: [{ b64_json: png.toString('base64') }] })

test('a configured Images API edit sends one multipart request with only the selected local images', async () => {
  for (const images of [[pngInput], [pngInput, pngInput]]) {
    let requests = 0
    const result = await requestImage({ ...inputs, baseUrl: `${baseUrl}/images/edits/`, images, supportsEdits: true,
      ...(images.length > 1 && { responseFormat: 'b64_json' }), fetch: async (url, options) => {
        requests++
        assert.equal(url, `${baseUrl}/images/edits`)
        const request = new Request(url, options)
        assert.equal(request.method, 'POST')
        assert.equal(request.redirect, 'error')
        assert.equal(request.headers.get('authorization'), `Bearer ${inputs.key}`)
        const form = await request.formData()
        const field = images.length === 1 ? 'image' : 'image[]'
        const files = form.getAll(field)
        assert.equal(files.length, images.length)
        assert.deepEqual([...new Set(form.keys())].sort(), ['model', 'prompt', 'n', field, ...(images.length > 1 ? ['response_format'] : [])].sort())
        assert.equal(form.get('model'), inputs.model)
        assert.equal(form.get('prompt'), inputs.prompt)
        assert.equal(form.get('n'), '1')
        assert.equal(form.get('response_format'), images.length > 1 ? 'b64_json' : null)
        for (const file of files) {
          assert.match(file.name, /^reference-\d+\.png$/)
          assert.equal(file.type, 'image/png')
          assert.deepEqual(Buffer.from(await file.arrayBuffer()), png)
        }
        return answer()
      } })
    assert.equal(requests, 1)
    assert.deepEqual(result, { bytes: png, mime: 'image/png' })
  }
  assert.equal(imageApiUrls(`${baseUrl}/images/edits`).models, `${baseUrl}/models`)
})

test('custom edit refuses unsaved capability, mismatched or oversized references, and does not replay a provider denial', async () => {
  const large = { bytes: Buffer.concat([png, Buffer.alloc(9 * 1024 * 1024)]), mediaType: 'image/png' }
  let requests = 0
  const common = { ...inputs, baseUrl, images: [pngInput], supportsEdits: true, fetch: async () => {
    requests++
    return Response.json({ error: 'synthetic-provider-debug' }, { status: 400 })
  } }
  for (const denied of [
    { supportsEdits: false }, { supportsEdits: 'true' }, { images: null }, { images: { source: 'data:image/png' } },
    { images: [pngInput, pngInput, pngInput, pngInput, pngInput] }, { images: [{ ...pngInput, mediaType: 'image/jpeg' }] },
    { images: [{ bytes: 'not a Buffer', mediaType: 'image/png' }] }, { images: [large, large] },
    { images: [{ bytes: Buffer.concat([large.bytes, Buffer.alloc(2 * 1024 * 1024)]), mediaType: 'image/png' }] },
  ]) await assert.rejects(requestImage({ ...common, ...denied }))
  assert.equal(requests, 0)
  await assert.rejects(requestImage(common), { message: 'The image provider could not generate the image.' })
  assert.equal(requests, 1)
})
