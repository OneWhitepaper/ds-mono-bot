// Stage redistributable Flow assets from a release operator's offline directory.
// The matching hashes are pinned in the same checkout used to build the client.
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileHash } from '../src/distribution/files.mjs'

const source = fileURLToPath(new URL('../../plugins/Toonflow-app/', import.meta.url))

async function allowedHashes() {
  const ffmpeg = await readFile(join(source, 'packages/ffmpeg/src/catalog.ts'), 'utf8')
  const tools = new Map()
  for (const [, name, hash] of ffmpeg.matchAll(/fileName: "(ff(?:mpeg|probe)-[\w-]+\.gz)",\s*sha256: "([a-f0-9]{64})"/gu)) {
    tools.set(name, hash)
  }
  const models = new Set()
  const modelRoot = join(source, 'apps/server/src/utils/localModel')
  const files = await readdir(join(modelRoot, 'assets'))
  for (const file of ['index.ts', 'catalog.ts', ...files.filter(name => name.endsWith('.ts')).map(name => 'assets/' + name)]) {
    const catalog = await readFile(join(modelRoot, file), 'utf8')
    for (const [, hash] of catalog.matchAll(/sha256: "([a-f0-9]{64})"/gu)) models.add(hash)
  }
  if (!models.size || !tools.size) throw new Error('Missing pinned runtime catalog')
  return { tools, models }
}

export async function stageRuntime(input, output) {
  const { tools, models } = await allowedHashes()
  const entries = await readdir(input)
  if (!entries.length) throw new Error('Empty runtime input')
  for (const name of entries) {
    const file = join(input, name)
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/u.test(name) || !(await lstat(file)).isFile()) {
      throw new Error('Expected a flat directory of runtime files')
    }
    const hash = await fileHash(file)
    const tool = tools.get(name)
    if (tool ? tool !== hash : !models.has(hash)) throw new Error('Unrecognized runtime asset ' + name)
    const destination = join(output, 'runtime', tool ? 'ffmpeg/b6.1.1' : 'models/' + hash, name)
    await mkdir(dirname(destination), { recursive: true })
    const temporary = destination + '.' + randomUUID()
    try {
      await copyFile(file, temporary)
      if (await fileHash(temporary) !== hash) throw new Error('Corrupt runtime copy')
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true })
    }
    console.log('Verified', name)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , input, output] = process.argv
  if (!input || !output) throw new Error('Expected the asset folder and output directory')
  await stageRuntime(resolve(input), resolve(output))
}
