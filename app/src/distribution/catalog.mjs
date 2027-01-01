import { createPublicKey, verify } from 'node:crypto'
import { compareVersionDesc, isNewer, parseVersion } from '../update-feed-helpers.mjs'

export const defaultOrigin = 'https://download.agentera.com.cn'
export const componentIds = ['momo-go', 'momo-flow']
export const catalogPath = '/manifests/catalog.json'
const maxCatalog = 4 * 1024 * 1024

export function failure(code) {
  return Object.assign(new Error('Distribution: ' + code), { code })
}

export function trustConfig({ origin = defaultOrigin, publicKey, goExecutable, bundledFlow, nightly = false }, { development = false } = {}) {
  const url = new URL(origin)
  const local = development && url.protocol === 'http:' && url.hostname === '127.0.0.1'
  if (url.origin !== origin || (!local && url.protocol !== 'https:')) throw failure('origin')
  if (!publicKey) throw failure('configuration')
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw failure('configuration')
  if (goExecutable && !/^[a-f0-9]{64}$/u.test(goExecutable)) throw failure('configuration')
  if (bundledFlow && (!parseVersion(bundledFlow.version) || !/^[a-f0-9]{64}$/u.test(bundledFlow.tree) ||
      !Number.isSafeInteger(bundledFlow.unpacked) || bundledFlow.unpacked <= 0 ||
      !Number.isSafeInteger(bundledFlow.build) || bundledFlow.build < 1)) throw failure('configuration')
  return { origin, publicKey, key, goExecutable, bundledFlow, nightly: nightly === true }
}

export function artifactUrl(origin, path) {
  if (!/^\/(?:components|desktop|runtime)\/[a-zA-Z0-9_./+-]+$/u.test(path) ||
      path.split('/').slice(1).some(name => !name || name === '.' || name === '..')) throw failure('origin')
  return origin + path
}

export function verifyCatalog(config, envelope) {
  if (typeof envelope?.payload !== 'string' || typeof envelope.signature !== 'string' ||
      envelope.payload.length > maxCatalog ||
      !verify('sha256', Buffer.from(envelope.payload), { key: config.key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(envelope.signature, 'base64'))) throw failure('signature')
  let data
  try { data = JSON.parse(envelope.payload) } catch { throw failure('catalog') }
  if (data?.schema !== 1 || !Array.isArray(data.artifacts)) throw failure('catalog')
  for (const entry of data.artifacts) {
    if (!entry || typeof entry !== 'object') throw failure('catalog')
    const component = componentIds.includes(entry.id)
    if ((!component && entry.id !== 'desktop') || !parseVersion(entry.version) || !parseVersion(entry.minDesktop) ||
        !Number.isSafeInteger(entry.build) || entry.build < 1 ||
        !Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[0-9a-f]{64}$/u.test(entry.sha256) ||
        !['stable', 'alpha', 'beta', 'nightly'].includes(entry.channel) ||
        (entry.channel === 'stable' && parseVersion(entry.version).pre !== null) ||
        !['x64', 'arm64'].includes(entry.arch) || !['win32', 'darwin', 'linux'].includes(entry.platform) ||
        !Number.isFinite(Date.parse(entry.publishedAt)) || typeof entry.notes !== 'string') throw failure('catalog')
    artifactUrl(config.origin, entry.path)
    if (component) {
      if (!entry.path.startsWith('/components/' + entry.id + '/') || !/^[a-f0-9]{64}$/u.test(entry.tree) ||
          (entry.id === 'momo-go' && !/^[a-f0-9]{64}$/u.test(entry.goExecutable)) ||
          !Number.isSafeInteger(entry.unpacked) || entry.unpacked <= 0) throw failure('catalog')
    } else if (!entry.path.startsWith('/desktop/' + entry.channel + '/') || !/^[A-Za-z0-9+/]{86}==$/u.test(entry.sha512)) throw failure('catalog')
  }
  return data.artifacts
}

export function candidates(entries, { id, desktop, platform = process.platform, arch = process.arch, channel = 'stable' }) {
  const preferred = channel === 'nightly' ? 'nightly' : 'stable'
  return entries.filter(entry => entry.id === id && entry.platform === platform && entry.arch === arch &&
    (entry.channel === 'stable' || channel === entry.channel || (channel === 'alpha' && entry.channel === 'beta')) &&
    !isNewer(entry.minDesktop, desktop))
    .sort((a, b) => compareVersionDesc(a.version, b.version) ||
      Number(b.channel === preferred) - Number(a.channel === preferred) || b.build - a.build)
}

export async function getCatalog(config, fetch, signal) {
  if (!config?.key) throw failure('configuration')
  const url = config.origin + catalogPath
  const timeout = AbortSignal.timeout(15000)
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error', credentials: 'omit', cache: 'no-store',
  })
  if (!response.ok) throw failure('http-' + response.status)
  if (response.url && response.url !== url) throw failure('origin')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > maxCatalog) throw failure('catalog')
    chunks.push(chunk)
  }
  let envelope
  try { envelope = JSON.parse(Buffer.concat(chunks).toString()) } catch { throw failure('catalog') }
  return { envelope, entries: verifyCatalog(config, envelope) }
}
