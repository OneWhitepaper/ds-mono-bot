// Build the standalone application using its own lockfile and platform-specific runtime.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { x as extractTar } from 'tar'

const appDir = fileURLToPath(new URL('../', import.meta.url))
// Express ignores absolute sendFile paths containing a dot directory, including
// the upstream site's admin login page. Only scratch space can live there.
const runtime = join(appDir, 'build', 'momo-flow')
const flow = join(appDir, 'flow')
const bunLicense = join(flow, 'BUN-LICENSE.md')
const patches = ['desktop.patch', 'providers.patch']
const overlays = {
  'momoAccount.ts': 'stores/momoAccount.ts',
  'account.vue': 'components/settings/panels/account/index.vue',
  'about.vue': 'components/settings/panels/about/index.vue',
  'homeAccount.vue': 'pages/home/momoHomeAccount.vue',
}
const logoFile = join(appDir, 'assets/momo-canvas-brush.ico')
const work = join(appDir, '.toonflow', 'work')
const cache = join(work, 'cache')
const repository = 'https://github.com/HBAI-Ltd/Toonflow-app.git'
const revision = '0f38ac1230179ee64445e81625e397d17d1a36b8'
const version = '2.2.0'
const bunVersion = '1.4.5'
const executable = process.platform === 'win32' ? 'bun.exe' : 'bun'
const platform = process.platform === 'win32' ? 'windows' : process.platform
const target = platform + '-' + (process.arch === 'arm64' ? 'aarch64' : process.arch)
// SHA-512 of @oven/bun-<target> tarballs from the npm registry.
const checksums = {
  'windows-x64': 'FNvply651vcE/GHgNWz6mZvhmkwBuu8Hw54oNzA+CQog+HW+542rXQmZqNHRkFxazD9L3xi+iTtvO3engAgJfw==',
  'windows-aarch64': 'MiPFZnBNDnBXgr1oONc5pizC4fOLjnIOfNkYdFEnWzLmoFTg86naZIG3SvS7d/GglpQSAnCKMAzSjI/TAckiRw==',
  'darwin-x64': 'qkLPMGHZM9NI6CeHTWwVezzmlo6cC4Ta7yUAjYIWXS366qQcOlcp75t2uZyiuVRBMPS0h9qE0tCcvCHGaFqjJg==',
  'darwin-aarch64': '4MIFXHmctH2EhAxLXm2/qxNtv17dFtLJylvaOCsrgq6KSqHTs6eW5YSrJjRbJxYUJaR901fsN8JfZOa+CsWpWQ==',
  'linux-x64': 'IWX9BELoGHAUtMonkeSaNaZwXzRk+oDw6Mk+HBFXd3KHYIBNBsIGRupMZPcgNoDbJpLu6gAJjIoIVPZtt1aJ1g==',
  'linux-aarch64': '4BXmsSKnjOrlGWqZV4x/oWa7AVoR+B6lCXddMzOAXBIm3t50eslg9wb66gmtW1AamEQ1l1CDvmmruysEhqOWMg==',
}

async function cachedFile(name, url, checksum) {
  const file = join(cache, name)
  const valid = bytes => createHash('sha512').update(bytes).digest('base64') === checksum
  if (existsSync(file) && valid(await readFile(file))) return file
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
  if (!response.ok) throw new Error('Download failed for ' + name + ' (' + response.status + ')')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!valid(bytes)) throw new Error('Invalid checksum for ' + name)
  await writeFile(file, bytes)
  return file
}

async function prepareBun(stage) {
  const license = await readFile(bunLicense)
  if (createHash('sha256').update(license).digest('hex') !== '362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd') {
    throw new Error('Invalid checksum for the Bun ' + bunVersion + ' license')
  }
  await writeFile(join(stage, 'BUN-LICENSE.md'), license)
  const name = 'bun-' + target
  const archive = await cachedFile('oven-' + name + '-' + bunVersion + '.tgz',
    'https://registry.npmjs.org/@oven/' + name + '/-/' + name + '-' + bunVersion + '.tgz', checksums[target])
  await extractTar({ file: archive, cwd: stage, strip: 2, strict: true }, ['package/bin/' + executable])
  const bun = join(stage, executable)
  await chmod(bun, 0o755)
  if (execFileSync(bun, ['--version'], { encoding: 'utf8', windowsHide: true }).trim() !== bunVersion) {
    throw new Error('MoMo Flow requires Bun ' + bunVersion)
  }
  return bun
}

function checkout(source) {
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
    { cwd: source, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim()
  const submodule = resolve(appDir, '../plugins/Toonflow-app')
  git('init', '--quiet')
  try {
    git('fetch', '--quiet', '--no-tags', '--depth=1', submodule, revision)
  } catch {
    git('fetch', '--quiet', '--no-tags', '--depth=1', repository, revision)
  }
  git('checkout', '--quiet', '--detach', revision)
  if (git('rev-parse', 'HEAD') !== revision) throw new Error('Unexpected Toonflow source revision.')
}

async function writeNotices(source, stage) {
  const notices = new Map()
  async function collect(modules) {
    if (!existsSync(modules)) return
    for (const entry of await readdir(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const folder = join(modules, entry.name)
      if (entry.name.startsWith('@')) {
        await collect(folder)
        continue
      }
      const manifest = join(folder, 'package.json')
      if (!existsSync(manifest)) continue
      const { name, version, license } = JSON.parse(await readFile(manifest, 'utf8'))
      const id = name + '@' + version
      if (!notices.has(id)) {
        const lines = [id, typeof license === 'string' ? license : license?.type, 'https://www.npmjs.com/package/' + name + '/v/' + version]
        for (const file of await readdir(folder, { withFileTypes: true })) {
          if (file.isFile() && /^(license|licence|copying|notice|third[-_ ]?party.*notice)/i.test(file.name)) {
            lines.push(await readFile(join(folder, file.name), 'utf8'))
          }
        }
        notices.set(id, lines.filter(Boolean).join('\n'))
      }
      await collect(join(folder, 'node_modules'))
    }
  }
  await collect(join(source, 'node_modules'))
  const { workspaces } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  for (const pattern of workspaces) {
    const group = join(source, dirname(pattern))
    for (const name of await readdir(group)) await collect(join(group, name, 'node_modules'))
  }
  const text = [...notices.keys()].sort().map(key => notices.get(key)).join('\n\n')
  await writeFile(join(stage, 'THIRD-PARTY-NOTICES.txt'), text)
}

const required = [
  executable, 'LICENSE', 'BUN-LICENSE.md', 'THIRD-PARTY-NOTICES.txt',
  'build/web/index.html', 'build/web/locales/keys.json', 'logo.ico', 'upstream.json', 'Toonflow-app.tar.gz',
  'build/server/index.js', 'build/server/momo-host.js',
  'build/server/ffmpegWorker.js', 'build/server/localModelProcess.js', 'build/server/sandboxProcess.js',
  'build/server/node_modules/@firecrawl/anydoc-wasm/anydoc_wasm_bg.wasm',
  'build/mcp/stdio.js', 'build/nodes/textNode.umd.js', 'build/tools/canvas.tool.js',
  'build/ext/canvasNode.ext.js', 'build/skills/canvas', 'build/multiTenant/installed.json',
  ...['ecommerceStudio', 'shortDramaStudio', 'videoRemake'].map(name => 'build/panel/' + name + '.panel.js'),
]

// Work on the disposable checkout only. Keep the index as the expected source
// tree so build scripts cannot silently change upstream or MoMo files.
async function adaptDesktop(source) {
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
    { cwd: source, windowsHide: true, stdio: 'inherit' })
  git('apply', '--index', ...patches.map(name => join(flow, name)))
  const files = ['packages/assets/logo.ico']
  await copyFile(logoFile, join(source, files[0]))
  for (const [name, destination] of Object.entries(overlays)) {
    const path = 'apps/web/src/' + destination
    await copyFile(join(flow, name), join(source, path))
    files.push(path)
  }
  git('add', '--', ...files)
  if (process.platform !== 'win32') {
    // Bun makes the target of the workspace's toonflow-mcp bin executable on POSIX.
    const mcpBin = 'packages/mcp/src/stdio.ts'
    await chmod(join(source, mcpBin), 0o755)
    git('update-index', '--chmod=+x', '--', mcpBin)
  }
}

async function build(source, stage) {
  const bun = await prepareBun(stage)
  checkout(source)
  await adaptDesktop(source)
  const logo = await readFile(logoFile)
  const env = { ...process.env, PATH: [stage, process.env.PATH].join(delimiter), appVersion: version }
  const run = (...args) => execFileSync(bun, ['--no-env-file', ...args],
    { env, cwd: source, windowsHide: true, stdio: 'inherit' })
  // Hoisting keeps Element Plus paths under the Windows limit. Vue's compiler
  // needs the TS 6 compiler API pinned by nodeScaffold, not the root TS 7 CLI.
  run('install', '--frozen-lockfile', '--ignore-scripts', '--no-progress', '--linker', 'hoisted')
  const vueModules = join(source, 'node_modules/vue/node_modules')
  await mkdir(vueModules, { recursive: true })
  await symlink(join(source, 'packages/nodeScaffold/node_modules/typescript'), join(vueModules, 'typescript'), 'junction')
  run('run', 'build:server')
  const host = join(source, 'momo-host.mjs')
  await copyFile(new URL('../src/toonflow-service.mjs', import.meta.url), host)
  run('build', host, '--target=bun', '--minify',
    '--external', '@silvia-odwyer/photon-node', '--external', '@firecrawl/anydoc',
    '--external', '@firecrawl/anydoc-wasm', '--external', 'just-bash',
    '--define', 'process.env.appVersion:' + JSON.stringify(version),
    '--outdir', join(source, 'build/server'))
  execFileSync('git', ['-c', 'core.autocrlf=false', 'diff', '--exit-code', '--name-status'],
    { cwd: source, windowsHide: true, stdio: 'inherit' })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar.gz', '--prefix=Toonflow-app/',
    '-o', join(stage, 'Toonflow-app.tar.gz'), revision], { cwd: source, windowsHide: true })
  // Bun creates node.exe and bun.exe aliases beside the compiler for build scripts.
  await rm(join(stage, 'bun-node'), { recursive: true, force: true })
  await mkdir(join(stage, 'build'))
  for (const group of ['web', 'server', 'mcp', 'nodes', 'tools', 'ext', 'panel', 'skills', 'multiTenant']) {
    await rename(join(source, 'build', group), join(stage, 'build', group))
  }
  await copyFile(join(source, 'LICENSE'), join(stage, 'LICENSE'))
  await writeFile(join(stage, 'logo.ico'), logo)
  await writeFile(join(stage, 'upstream.json'), JSON.stringify({
    repository, revision, version,
    sourceArchive: 'Toonflow-app.tar.gz',
    logoSha256: createHash('sha256').update(logo).digest('hex'),
  }, null, 2) + '\n')
  await writeNotices(source, stage)
  for (const name of required) {
    if (!existsSync(join(stage, name))) throw new Error('Missing MoMo Flow file ' + name)
  }
}

export async function prepareMoMoFlow() {
  if (!checksums[target]) throw new Error('Unsupported MoMo Flow target ' + target)
  const inputs = createHash('sha256').update(target)
  for (const file of [fileURLToPath(import.meta.url), join(appDir, 'src/toonflow-service.mjs'), logoFile, bunLicense,
    ...[...patches, ...Object.keys(overlays)].map(name => join(flow, name))]) {
    inputs.update(await readFile(file))
  }
  const fingerprint = inputs.digest('hex')
  const stamp = join(runtime, 'build-id')
  if (existsSync(stamp) && await readFile(stamp, 'utf8') === fingerprint &&
      required.every(name => existsSync(join(runtime, name)))) return
  await mkdir(cache, { recursive: true })
  await mkdir(dirname(runtime), { recursive: true })
  const scratch = await mkdtemp(join(work, 'b-'))
  const source = join(scratch, 'src')
  const stage = join(scratch, 'runtime')
  const previous = join(scratch, 'previous')
  try {
    await mkdir(source)
    await mkdir(stage)
    await build(source, stage)
    await writeFile(join(stage, 'build-id'), fingerprint)
    if (existsSync(runtime)) await rename(runtime, previous)
    try {
      await rename(stage, runtime)
    } catch (error) {
      if (existsSync(previous) && !existsSync(runtime)) await rename(previous, runtime)
      throw error
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await prepareMoMoFlow()
  console.log('MoMo Flow ' + version + ' ready for ' + target)
}
