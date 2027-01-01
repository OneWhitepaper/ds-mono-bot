import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const sayHandSource = '1c0dc91f48ef2a1f18515fe2997c22080aa5c786'
export const sayHandVersion = '0.2.0'
export const sayHandManifest = 'momo-build.json'
const checksums = {
  'sayhand.exe': '42dbc01da16cda7bfb009e0542e93ee1f1c193ba7706d91eb0c9c966bf0f7645',
  'sayhand.com': '0756d1c3af88df9f6230585e87f7bd51bce326821446c1330eae134408ba47b6',
  'LICENSE': '861ffd5fab11bfff7fbbae1b3c77b0198057fbab3815f746bd052a246e988bd0',
  'THIRD-PARTY-LICENSES.txt': 'a3faf3842b1c137a5c256d56ce6bf54f8988f686b04168bef90876f0acfb1994',
  'README.md': '4122e19d1736dea1c0748137c5ac675789267f7ec7be3e0b6f2887d45e168745',
  'README.zh-CN.md': '67c6305f8fd969f5b08d844458b190bb984ef95549f7590c27ef582bf80f6a13',
  '.env.example': '5e92a61bfe8d9e1b29662fc3ac600a3f18a3ef3a8ca50671457b16970ea812c6',
}
export const wakeFiles = {
  'sherpa-onnx-c-api.dll': 'b0801cd8eeead83213c60b92cc004de6f3ac4cd4a9ac7c388c16b97c590f1e99',
  'onnxruntime.dll': '7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25',
  'onnxruntime_providers_shared.dll': '551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d',
  'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx': '017af32f2c0138f931d05fbc009ee864295e910aff304f77d2f563815fc834fb',
  'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx': 'fe53b8d6a07bc5373d1770649025a5a985c8fb3dab70323386a1b73aacba0546',
  'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx': '431de10b554f134ef8af320feea2db337e641290449a3d3f6cb6e5f5fd2c9c3d',
  'tokens.txt': '72316508d9119696145abc6f1f8cdc46287535c34e5ce7e595f845cb1499cf2e',
}
export const upstreamFiles = Object.keys(checksums)
export const sayHandFiles = [...upstreamFiles, ...Object.keys(wakeFiles)]
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Read this manifest only from a build or a verified runtime, never from the writable app directory.
export async function sayHandExecutable(runtime, extension) {
  try {
    const path = join(runtime, sayHandManifest)
    if (!(await lstat(path)).isFile()) return null
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    if (manifest?.source !== sayHandSource || (extension && manifest.extension !== extension)) return null
    if (!/^[a-f0-9]{64}$/u.test(manifest.extension) || !/^[a-f0-9]{64}$/u.test(manifest.exe)) return null
    return manifest.exe === checksums['sayhand.exe'] ? null : manifest.exe
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw error
  }
}

export async function matchesReleaseFile(path, name, executable) {
  try {
    const expected = name === 'sayhand.exe' && executable ? executable : checksums[name] ?? wakeFiles[name]
    return sayHandFiles.includes(name) && (await lstat(path)).isFile() && digest(await readFile(path)) === expected
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
