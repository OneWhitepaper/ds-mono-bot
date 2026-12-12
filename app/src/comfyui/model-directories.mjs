import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

// The ComfyUI extra-model-paths config also accepts executable custom_nodes roots.
const categories = {
  checkpoints: ['checkpoints'],
  configs: ['configs'],
  loras: ['loras'],
  vae: ['vae'],
  vae_approx: ['vae_approx'],
  text_encoders: ['text_encoders', 'clip'],
  clip_vision: ['clip_vision'],
  diffusion_models: ['diffusion_models', 'unet'],
  diffusers: ['diffusers'],
  controlnet: ['controlnet', 't2i_adapter'],
  style_models: ['style_models'],
  embeddings: ['embeddings'],
  gligen: ['gligen'],
  upscale_models: ['upscale_models'],
  latent_upscale_models: ['latent_upscale_models'],
  hypernetworks: ['hypernetworks'],
  photomaker: ['photomaker'],
  classifiers: ['classifiers'],
  model_patches: ['model_patches'],
  audio_encoders: ['audio_encoders'],
  background_removal: ['background_removal'],
  frame_interpolation: ['frame_interpolation'],
  geometry_estimation: ['geometry_estimation'],
  optical_flow: ['optical_flow'],
  detection: ['detection'],
}
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u
const validPath = path => typeof path === 'string' && isAbsolute(path) && !/[\u0000-\u001f]/u.test(path)

async function isDirectory(path) {
  return stat(path).then(entry => entry.isDirectory(), () => false)
}

async function modelPaths(directory) {
  const paths = {}
  for (const [category, aliases] of Object.entries(categories)) {
    const found = []
    for (const alias of aliases) {
      const canonical = await realpath(join(directory, alias)).catch(() => null)
      if (!validPath(canonical)) continue
      const location = relative(directory, canonical)
      if (!location || location === '..' || location.startsWith('..' + sep) || isAbsolute(location)
        || location.split(sep).some(part => part.toLowerCase() === 'custom_nodes')) continue
      if (await isDirectory(canonical)) found.push(canonical)
    }
    if (found.length > 0) paths[category] = [...new Set(found)].join('\n')
  }
  return paths
}

async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const pending = join(dirname(path), `.${basename(path)}-${randomUUID()}`)
  try {
    await writeFile(pending, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    await rename(pending, path)
  } finally {
    await rm(pending, { force: true })
  }
}

export function createModelDirectories(root) {
  const registry = join(root, 'model-directories.json')
  const extraPaths = join(root, 'extra-model-paths.json')

  async function list() {
    const found = await readFile(registry, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    if (!Array.isArray(found) || found.some(item => !idPattern.test(item?.id) || !validPath(item?.path))) {
      throw new Error('The ComfyUI model directory record is invalid.')
    }
    return found
  }

  async function add(selection) {
    if (!validPath(selection)) throw new Error('Choose a valid ComfyUI models directory.')
    const path = await realpath(selection).catch(() => null)
    if (!validPath(path) || !await isDirectory(path) || Object.keys(await modelPaths(path)).length === 0) {
      throw new Error('Choose the models directory containing model folders such as checkpoints, loras or vae.')
    }
    const directories = await list()
    if (!directories.some(item => item.path === path)) await writeJson(registry, [...directories, { id: randomUUID(), path }])
  }

  async function remove(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Choose a connected ComfyUI model directory.')
    const directories = await list()
    const remaining = directories.filter(item => item.id !== id)
    if (remaining.length !== directories.length) await writeJson(registry, remaining)
  }

  async function prepare() {
    const config = {}
    for (const { id, path } of await list()) {
      if (await realpath(path).catch(() => null) !== path) continue
      const paths = await modelPaths(path)
      if (Object.keys(paths).length > 0) config[id] = { is_default: false, ...paths }
    }
    if (Object.keys(config).length === 0) {
      await rm(extraPaths, { force: true })
      return null
    }
    await writeJson(extraPaths, config)
    return extraPaths
  }

  return { list, add, remove, prepare }
}
