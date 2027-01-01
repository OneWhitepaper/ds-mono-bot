// electron-builder's beforePack hook. The native modules go into the package as npm installed them
// (npmRebuild: false), so they fit only the architecture of the Node that ran npm. An app built for
// another architecture would carry them and not start, so such a build stops here.
import { Arch } from 'electron-builder'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildComputerHelper } from './build-computer-helper.mjs'
import { checkLocalPlugin } from './check-local-plugin.mjs'
import { notarizeMacApp } from './notarize-macos.mjs'
import { prepareDistribution } from './distribution.mjs'
import { prepareMoMoFlow } from './prepare-momo-flow.mjs'
import { preparePrimaryRuntime, runtimeTarget } from './prepare-runtime.mjs'
import { prepareSayHand as buildSayHand } from './prepare-sayhand.mjs'

const WHERE = {
  darwin: { x64: 'on an Intel Mac, or under Rosetta with an x64 Node', arm64: 'on a Mac with Apple silicon' },
}

/** @returns {string | undefined} why this Node cannot build an app for `target` */
export function archProblem({ target, platform, host = process.arch, targets = [] }) {
  // electron-builder packs a universal app one architecture at a time: the hook only sees the
  // inner x64/arm64 builds, so a universal request is known from the requested targets.
  if (target === 'universal' || targets.includes('universal')) return 'A universal app would need the native modules of both architectures. Build one app per architecture.'
  if (target === host) return undefined
  const where = WHERE[platform]?.[target] ?? `with an ${target} Node`
  return `This Node runs on ${host}, so npm installed ${host} native modules, and an ${target} app with them would not start. Install the dependencies and build ${where}.`
}

/**
 * The Office payload the package ships next to the asar through extraResources; it must
 * match the package's own platform and architecture, which the arch check guarantees.
 * @param {*} context - electron-builder's beforePack context.
 * @returns {{ target: string, output: string, cache: string, version: string }}
 */
export function officeRuntimeRequest(context) {
  const target = runtimeTarget(context.electronPlatformName, Arch[context.arch])
  if (target === undefined) throw new Error(`No Office runtime payload for ${context.electronPlatformName} ${Arch[context.arch]}.`)
  // The context's packager is the PlatformPackager; the app directory lives on its Packager
  // (.info), exposed directly as projectDir. For this one-package app they are the same.
  const appDir = context.packager.appDir ?? context.packager.projectDir
  return {
    target,
    output: join(appDir, 'build', 'runtime'),
    cache: process.env.DS_BOT_RUNTIME_CACHE ?? join(appDir, 'build', 'runtime-cache'),
    version: context.packager?.appInfo?.version
      ?? JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  }
}

export async function beforePack(context, prepare = preparePrimaryRuntime, exists = existsSync, {
  buildHelper = buildComputerHelper,
  notarizeHelper = notarizeMacApp,
  checkPlugin = checkLocalPlugin,
  prepareFlow = prepareMoMoFlow,
  distribute = prepareDistribution,
  prepareSayHand = buildSayHand,
  env = process.env,
} = {}) {
  const targets = []
  for (const archToNames of context.packager?.packagerOptions?.targets?.values() ?? [])
    for (const arch of archToNames.keys()) targets.push(Arch[arch])
  const problem = archProblem({ target: Arch[context.arch], platform: context.electronPlatformName, targets })
  if (problem !== undefined) throw new Error(problem)
  const appDir = context.packager?.appDir ?? context.packager?.projectDir
  if (typeof appDir === 'string' && !exists(join(appDir, 'ui', 'dist', 'index.html'))) {
    throw new Error('The built frontend (ui/dist/index.html) is missing. Run `npm run build` before packaging.')
  }
  await checkPlugin(appDir)
  const runtime = officeRuntimeRequest(context)
  if (context.electronPlatformName === 'darwin') {
    if (env.MOMO_SKIP_NOTARIZATION !== '1' && !env.MOMO_NOTARY_PROFILE?.trim()) {
      throw new Error('Apple notarization is not configured. Set MOMO_NOTARY_PROFILE to an existing notarytool Keychain profile name.')
    }
    const { bundle } = await buildHelper({ platform: 'darwin', arch: Arch[context.arch], version: runtime.version })
    if (env.MOMO_SKIP_NOTARIZATION === '1') {
      console.warn('MoMo bot: skipping helper notarization by explicit MOMO_SKIP_NOTARIZATION=1; this app is not ready for distribution.')
    } else {
      await notarizeHelper(bundle, { profile: env.MOMO_NOTARY_PROFILE })
    }
  }
  if (runtime.target === 'win-x64') await prepareSayHand()
  await prepareFlow()
  await distribute(env)
  await prepare(runtime)
}
