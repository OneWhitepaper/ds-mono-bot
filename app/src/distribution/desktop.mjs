import { basename } from 'node:path'
import { artifactUrl, candidates, catalogPath, failure, getCatalog } from './catalog.mjs'

// Adapt signed release records to the existing macOS staging and manual
// release-page paths. The checksum response comes from the same signed record.
export function desktopFeed({ config, current, fetch, platform = process.platform, arch = process.arch, appImage = false }) {
  const suffix = { win32: '.exe', darwin: '.zip', linux: appImage ? '.AppImage' : '.deb' }[platform]
  const url = config.origin + catalogPath
  const allowed = new Map()
  async function list(signal) {
    const { entries } = await getCatalog(config, fetch, signal)
    const channel = config.nightly ? 'nightly' : 'alpha'
    const matches = candidates(entries, { id: 'desktop', desktop: current, channel, platform, arch })
    const versions = new Map()
    for (const entry of matches) {
      if (!entry.path.endsWith(suffix) || versions.has(entry.version)) continue
      const download = artifactUrl(config.origin, entry.path)
      const info = {
        version: entry.version, tag: 'v' + entry.version, releaseDate: entry.publishedAt, releaseNotes: entry.notes,
        path: download, sha512: entry.sha512, files: [{ url: download, sha512: entry.sha512, size: entry.size }],
        prerelease: entry.channel !== 'stable' && !config.nightly,
      }
      allowed.set(download, entry)
      versions.set(entry.version, info)
    }
    return [...versions.values()]
  }

  async function releases(input, init = {}) {
    if (input === url) {
      const results = await list(init.signal)
      return Response.json(results.map(info => ({
        tag_name: info.tag, html_url: info.path, body: info.releaseNotes,
        published_at: info.releaseDate, prerelease: info.prerelease,
        assets: [
          { name: basename(info.path), browser_download_url: info.path },
          { name: 'SHA256SUMS.txt', browser_download_url: info.path + '.sha256' },
        ],
      })))
    }
    if (input.endsWith('.sha256')) {
      const asset = input.slice(0, -7)
      const entry = allowed.get(asset)
      if (!entry) throw failure('origin')
      return new Response(entry.sha256 + '  ' + basename(asset) + '\n')
    }
    if (!allowed.has(input)) throw failure('origin')
    return fetch(input, { ...init, redirect: 'error', credentials: 'omit' })
  }

  return { url, list, releases, permits: input => allowed.has(input) }
}
