import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

const MAX_AUTH_CONFIG_BYTES = 256 * 1024
const PROVIDER_AUTH_KEYS = new Set(['base_url', 'env_key', 'experimental_bearer_token', 'requires_openai_auth'])
const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

function readConfig(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_AUTH_CONFIG_BYTES) return undefined
    const buffer = Buffer.allocUnsafe(stat.size)
    return buffer.toString('utf8', 0, readSync(fd, buffer))
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const TOML_KEY = /^(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')$/u

function tableSegment(source) {
  const key = source.trim()
  if (!TOML_KEY.test(key)) return undefined
  if (key.startsWith("'")) return key.slice(1, -1)
  if (key.startsWith('"')) {
    try { return JSON.parse(key) } catch { return undefined }
  }
  return key
}

function stringValue(raw) {
  if (raw === undefined) return undefined
  const match = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'))\s*(?:#.*)?$/u.exec(raw)
  return match === null ? undefined : tableSegment(match[1])
}

function endTomlString(source, start) {
  const quote = source[start]
  const marker = source.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote
  for (let index = start + marker.length; index < source.length; index++) {
    if (quote === '"' && source[index] === '\\') index++
    else if (source.startsWith(marker, index)) return index + marker.length - 1
    else if (marker.length === 1 && source[index] === '\n') return -1
  }
  return -1
}

// Only split between TOML statements. Text inside multiline strings or arrays
// may contain lines that look like a model provider or a credential field.
function tomlStatements(source) {
  const statements = []
  let start = 0
  let depth = 0
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === '"' || char === "'") {
      index = endTomlString(source, index)
      if (index < 0) return undefined
    } else if (char === '#') {
      const newline = source.indexOf('\n', index)
      index = (newline < 0 ? source.length : newline) - 1
    } else if (char === '[' || char === '{') {
      depth++
    } else if (char === ']' || char === '}') {
      if (--depth < 0) return undefined
    } else if (char === '\n' && depth === 0) {
      statements.push(source.slice(start, index))
      start = index + 1
    }
  }
  if (depth !== 0) return undefined
  statements.push(source.slice(start))
  return statements
}

function codexProviderFields(source) {
  const statements = tomlStatements(source)
  if (statements === undefined) return undefined
  let selected
  let fields
  let top = true
  for (const raw of statements) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      top = false
      const table = /^\[\s*model_providers\s*\.\s*(.*?)\s*\]\s*(?:#.*)?$/u.exec(line)
      const name = table && tableSegment(table[1])
      fields = selected !== undefined && name === selected.name ? (selected.fields ??= Object.create(null)) : undefined
      continue
    }
    const assignment = /^([\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*=\s*([\s\S]*)$/u.exec(line)
    if (assignment === null) continue
    const key = tableSegment(assignment[1])
    const value = assignment[2]
    if (key === undefined) continue
    if (top && key === 'model_provider') {
      if (selected !== undefined) return undefined
      selected = { name: stringValue(value) }
    } else if (fields !== undefined && PROVIDER_AUTH_KEYS.has(key)) {
      if (Object.hasOwn(fields, key)) return undefined
      fields[key] = value
    }
  }
  return selected
}

// Only the selected service can identify the default configuration. Never return
// its credentials or infer that they are valid from their presence on disk.
export function codexCustomAuth(root, usesEnvKey) {
  const source = readConfig(join(root, 'config.toml'))
  if (source === undefined) return false
  const selected = codexProviderFields(source)
  if (selected === undefined) return null
  const fields = selected.fields
  if (fields === undefined) return selected.name === undefined || selected.name === 'openai' ? false : null
  const needsOpenAi = fields.requires_openai_auth
  if (/^true\s*(?:#.*)?$/u.test(needsOpenAi ?? '')) return false
  if (needsOpenAi !== undefined && !/^false\s*(?:#.*)?$/u.test(needsOpenAi)) return null
  if (!nonEmpty(stringValue(fields.base_url))) return null
  const envKey = stringValue(fields.env_key)
  if (nonEmpty(envKey)) return usesEnvKey(envKey) ? true : null
  return nonEmpty(stringValue(fields.experimental_bearer_token)) ? true : null
}

export function geminiAuthSettings(root) {
  try {
    const data = JSON.parse(readConfig(join(root, 'settings.json')) ?? 'null')
    const auth = data?.security?.auth
    return { selected: auth?.enforcedType ?? auth?.selectedType ?? data?.selectedAuthType,
      external: auth?.useExternal === true }
  } catch {
    return {}
  }
}

export function hasGeminiOAuth(root) {
  try {
    const data = JSON.parse(readConfig(join(root, 'oauth_creds.json')) ?? 'null')
    return nonEmpty(data?.refresh_token) || nonEmpty(data?.access_token)
  } catch {
    return false
  }
}

export function geminiNativeEnv(root) {
  try {
    const env = parseEnv(readConfig(join(root, '.env')) ?? readConfig(join(root, '..', '.env')) ?? '')
    return { gemini: nonEmpty(env.GEMINI_API_KEY), vertex: nonEmpty(env.GOOGLE_API_KEY),
      forceFile: env.GEMINI_FORCE_FILE_STORAGE === 'true' }
  } catch {
    return {}
  }
}
