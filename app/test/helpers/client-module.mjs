import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const require = createRequire(new URL('../../package.json', import.meta.url))

export async function loadClientModule(entry) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true, format: 'cjs', platform: 'browser', write: false,
    external: ['react', 'react-dom'],
  })
  const module = { exports: {} }
  // Shared client source must use the desktop's React instance and the test's realm.
  compileFunction(outputFiles[0].text, ['require', 'module', 'exports'])(require, module, module.exports)
  return module.exports
}
