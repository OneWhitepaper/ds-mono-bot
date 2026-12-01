import { createHash } from 'node:crypto'

const MAX_INPUT = 24_576
const MAX_ARGUMENTS = 64
const MAX_SERVERS = 16
const PKG = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([a-z][a-z0-9._-]*|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?))?$/
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const REF = /\$\{(?:DSH_SECRET_|env:)?([A-Z][A-Z0-9_]{0,63})\}|\$DSH_SECRET_([A-Z][A-Z0-9_]{0,63})\b/g
const CANONICAL_REF = /\$\{DSH_SECRET_[A-Z][A-Z0-9_]{0,63}\}/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/
const SHELL = /[;&|<>`$()\\]|%[A-Za-z_][A-Za-z0-9_]*%/
const SENSITIVE = /credential|secret|token|password|passwd|authorization|cookie|signature|x[_.-].*auth|(?:^|[_.-])(?:auth|key|sig|code)(?:[_.-]|$)|(?:api|access|private|subscription|client|service|license)key/i
const BLOCKED_ENV = /^(?:PATH$|PATHEXT$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|COMSPEC$|SHELL$|ENV$|BASH_ENV$|IFS$|BASHOPTS$|SHELLOPTS$|ELECTRON_|COREPACK_|LD_|DYLD_|NODE_|NPM_|PNPM_|GIT_)/i
const AUTH_SCHEME = /^(?:(?:bearer|basic|token)[ \t]+)?(?:\$\{DSH_SECRET_[A-Z][A-Z0-9_]{0,63}\})$/i
const LITERAL_CREDENTIAL = /(?:\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|npm_[A-Za-z0-9]{12,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b|secret-ref:|\b(?:bearer|basic)\s+\S+)/i
const GITHUB_PART = /^[A-Za-z0-9_.-]{1,100}$/
const GITHUB_PLUGIN = /^github:([A-Za-z0-9_-]{1,39})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})#([a-fA-F0-9]{40})$/
const DSH_INSTALL = /^dsh\s+plugins?\s+(?:add|install)\b/i

function invalid(message) {
  return Object.assign(new Error(message), { code: 'invalid' })
}

function unsafeCredential() {
  throw Object.assign(invalid('Use a named credential placeholder such as ${API_KEY} instead of pasting a credential.'), { reason: 'credential' })
}

function unsupportedShell() {
  throw invalid('Use one install source without shell operators or shell substitution.')
}

function unsafePath() {
  throw invalid('A safe relative skill path is required.')
}

export function skillPathSegments(value) {
  if (typeof value !== 'string' || value.length > 1024 || value.startsWith('/')) unsafePath()
  if (value === '' || value === '.') return []
  const parts = value.split('/')
  if (parts.length > 24 || parts.some(part => !part || part.length > 180 || CONTROL.test(part)
    || /[<>:"|?*\\]/.test(part) || /[. ]$/.test(part) || part === '..' || part === '.'
    || /^(?:\.git|\.git~\d+|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part.normalize('NFKC')))) unsafePath()
  return parts
}

function asText(value, label) {
  if (typeof value !== 'string' || value.length > 2048 || CONTROL.test(value)) throw invalid(`${label} must be bounded text.`)
  return value
}

function withoutRefs(text) {
  return text.replace(CANONICAL_REF, '')
}

function normalizedValue(text, names) {
  return text.replace(REF, (_, braced, bare) => {
    const name = braced ?? bare
    names.add(name)
    return `\${DSH_SECRET_${name}}`
  })
}

function checkCredentialLiteral(value) {
  if (LITERAL_CREDENTIAL.test(withoutRefs(value))) unsafeCredential()
}

function isCredentialField(key) {
  return SENSITIVE.test(key.replace(/([a-z0-9])([A-Z])/g, '$1-$2'))
}

function normalizeArg(value, names) {
  const text = normalizedValue(asText(value, 'Each command argument'), names)
  const bare = withoutRefs(text)
  const urlArg = /^(?:(?:--?[\w.-]+)=)?(https?:\/\/\S+)$/i.exec(text)
  if (urlArg) remoteUrl(urlArg[1], names)
  const forbidden = urlArg ? /[;|<>`$()\\]|%[A-Za-z_][A-Za-z0-9_]*%/ : SHELL
  if (forbidden.test(bare)) unsupportedShell()
  checkCredentialLiteral(text)
  return text
}

function words(text) {
  if (CONTROL.test(text.replaceAll('\t', ''))) unsupportedShell()
  const args = []
  let word = ''
  let quote = ''
  let started = false
  const push = () => {
    if (started) args.push(word)
    started = false
    word = ''
    if (args.length > MAX_ARGUMENTS + 1) throw invalid('The install command has too many arguments.')
  }
  for (const char of text) {
    if (quote !== '') {
      if (char === quote) quote = ''
      else word += char
    } else if (char === ' ' || char === '\t') push()
    else {
      started = true
      if (char === '"' || char === "'") quote = char
      else word += char
    }
  }
  if (quote !== '') throw invalid('Close each quote in the install command.')
  push()
  return args
}

function packageParts(spec) {
  const match = PKG.exec(spec)
  if (!match || spec.length > 256) throw invalid('Use an npm package spec with an optional exact version or tag.')
  checkCredentialLiteral(spec)
  return match
}

function plugin(spec) {
  checkCredentialLiteral(spec)
  const git = GITHUB_PLUGIN.exec(spec)
  if (git) {
    const [, owner, name, sha] = git
    const pinned = `github:${owner}/${name}#${sha.toLowerCase()}`
    return { kind: 'plugin', sourceType: 'npm', source: pinned, name, spec: pinned }
  }
  const [, name] = packageParts(spec)
  return { kind: 'plugin', sourceType: 'npm', source: spec, name, spec }
}

function decode(value) {
  try { return decodeURIComponent(value) } catch { throw invalid('The install source contains invalid URL encoding.') }
}

export function isGitRef(value) {
  return Boolean(value) && value !== '@' && !CONTROL.test(value) && !/[ ~^:?*[\\]/.test(value)
    && !/\.\.|@\{|\.$/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
}

function checkGithubRef(value) {
  if (value.length > 180 || !isGitRef(value)) throw invalid('Use a valid GitHub branch, tag, or commit.')
  return value
}

function safeUrl(input) {
  const raw = /^https?:\/\/([^/?#]+)(.*)$/i.exec(input)
  if (!raw || CONTROL.test(input) || /\s|\\/.test(input)) throw invalid('Use a valid HTTP or HTTPS address.')
  if (raw[1].includes('@')) unsafeCredential()
  if (raw[2].includes('#')) throw invalid('Use an address without a fragment.')
  let url
  try { url = new URL(input) } catch { throw invalid('Use a valid HTTP or HTTPS address.') }
  if (url.username || url.password) unsafeCredential()
  return { url, rest: raw[2] }
}

function github(input) {
  const { url, rest } = safeUrl(input)
  if (url.origin !== 'https://github.com' || rest.includes('?')) throw invalid('Use an HTTPS GitHub repository or skill directory URL.')
  const [owner, repoInput, view, refInput, ...tail] = rest.replace(/\/$/, '').slice(1).split('/')
  const repo = repoInput?.replace(/\.git$/, '')
  if (!GITHUB_PART.test(owner ?? '') || !GITHUB_PART.test(repo ?? '') || /^\.+$/.test(owner) || /^\.+$/.test(repo)) unsafePath()
  const repository = `https://github.com/${owner}/${repo}`
  if (view === undefined) {
    checkCredentialLiteral(repository)
    return { kind: 'skill', sourceType: 'github', source: repository, repository }
  }
  if (!['tree', 'blob'].includes(view) || !refInput || (view === 'blob' && tail.at(-1) !== 'SKILL.md')) {
    throw invalid('Use a GitHub repository, directory, or SKILL.md URL.')
  }
  const ref = checkGithubRef(decode(refInput))
  const file = view === 'blob' ? 'SKILL.md' : undefined
  const selected = file ? tail.slice(0, -1) : tail
  const parts = selected.map(part => {
    const segment = decode(part)
    if (segment.includes('/')) unsafePath()
    return segment
  })
  const path = parts.join('/')
  if ((parts.length && !path) || parts.includes('') || parts.includes('.')) unsafePath()
  skillPathSegments(path)
  const source = `${repository}/${view}/${encodeURIComponent(ref)}${parts.map(part => `/${encodeURIComponent(part)}`).join('')}${file ? `/${file}` : ''}`
  checkCredentialLiteral(`${repository}/${ref}/${path}`)
  return { kind: 'skill', sourceType: 'github', source, repository, ref, ...(path ? { path } : {}), ...(file ? { file } : {}) }
}

function requirements(names) {
  return [...names].sort().map(name => ({ name }))
}

function stringMap(raw, names, kind) {
  if (!isObject(raw) || Object.keys(raw).length > 32) throw invalid(`Use a JSON object for MCP ${kind}.`)
  const keys = new Set()
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => {
    if (kind === 'environment variables') {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || BLOCKED_ENV.test(key)) throw invalid('This MCP environment variable is not supported.')
    } else if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(key) || /^(?:connection|transfer-encoding|host|content-length)$/i.test(key)) {
      throw invalid('This MCP header is not supported.')
    }
    checkCredentialLiteral(key)
    const lower = key.toLowerCase()
    if (keys.has(lower)) throw invalid(`An MCP ${kind} name is duplicated.`)
    keys.add(lower)
    const text = normalizedValue(asText(value, `Each MCP ${kind} value`), names)
    if (isCredentialField(key) && !AUTH_SCHEME.test(text)) unsafeCredential()
    if (withoutRefs(text).includes('$')) unsupportedShell()
    checkCredentialLiteral(text)
    return [key, text]
  }))
}

function stdio(command, args, env, names) {
  if (typeof command !== 'string' || !/^(?:npx|npm|pnpm)(?:\.cmd)?$/.test(command)) throw invalid('Use an npm, npx, or pnpm MCP runner.')
  if (!Array.isArray(args) || args.length > MAX_ARGUMENTS) throw invalid('Use a bounded list of MCP arguments.')
  const normalized = args.map(value => normalizeArg(value, names))
  const runner = command.replace(/\.cmd$/, '')
  let at = 0
  if (runner === 'npm' || runner === 'pnpm') {
    if (normalized[at++] !== (runner === 'npm' ? 'exec' : 'dlx')) throw invalid('Use npm exec or pnpm dlx to run an MCP npm package.')
  }
  if (runner !== 'pnpm' && ['--yes', '-y'].includes(normalized[at])) at++
  if (normalized[at] === '--') at++
  const spec = normalized[at]
  if (!spec || spec.startsWith('-')) throw invalid('Unsupported runner arguments; put the npm package before server arguments.')
  const [, fullName] = packageParts(spec)
  const trailing = normalized.slice(at + 1)
  for (const [idx, arg] of trailing.entries()) {
    const option = /^--?([\w.-]+)(?:=(.*))?$/.exec(arg)
    if (option && isCredentialField(option[1])) {
      const value = option[2] ?? trailing[idx + 1]
      if (!AUTH_SCHEME.test(value ?? '')) unsafeCredential()
    }
    // npm exec consumes flags before its separator as npm options.
    if (runner === 'npm' && normalized[at - 1] !== '--' && arg.startsWith('-')) {
      throw invalid('Place -- before the package in npm exec when passing server flags.')
    }
  }
  const name = fullName.split('/').at(-1)
  const config = { transport: 'stdio', command, args: normalized, ...(env !== undefined ? { env: stringMap(env, names, 'environment variables') } : {}) }
  const source = `${command} ${normalized.slice(0, at + 1).join(' ')}`
  return { config, name, source, spec }
}

function remoteUrl(input, names) {
  const text = normalizedValue(asText(input, 'MCP URL'), names)
  const { url, rest } = safeUrl(text)
  const rawHost = /^https?:\/\/([^/?#]+)/i.exec(text)[1]
  if (rawHost.includes('$')) throw invalid('Use a fixed MCP server host.')
  if (/[;|<>`]/.test(text)) unsupportedShell()
  checkCredentialLiteral(decode(rawHost))
  const path = rest.split('?')[0]
  const decodedPath = decode(path)
  if (withoutRefs(path).includes('$') || (decodedPath !== path && decodedPath.includes('$'))) unsupportedShell()
  checkCredentialLiteral(decodedPath)
  const query = rest.slice(path.length + 1)
  for (const pair of query === '' ? [] : query.split('&')) {
    const eq = pair.indexOf('=')
    const key = decode((eq < 0 ? pair : pair.slice(0, eq)).replaceAll('+', ' '))
    const raw = eq < 0 ? '' : pair.slice(eq + 1)
    const value = decode(raw.replaceAll('+', ' '))
    if (isCredentialField(key) && !AUTH_SCHEME.test(raw)) unsafeCredential()
    if (withoutRefs(key).includes('$') || withoutRefs(raw).includes('$') || (value !== raw && value.includes('$'))) unsupportedShell()
    checkCredentialLiteral(key)
    checkCredentialLiteral(value)
  }
  return { url: text, name: url.hostname, source: `${url.origin}${withoutRefs(path) || '/'}` }
}

function http(input, headers, names) {
  const { url, name, source } = remoteUrl(input, names)
  return { name, source, config: { transport: 'streamable-http', url, ...(headers !== undefined ? { headers: stringMap(headers, names, 'headers') } : {}) } }
}

function isObject(raw) {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
}

function mcpDefinition(raw, serverName) {
  if (!isObject(raw)) throw invalid('Each MCP server definition must be a JSON object.')
  const name = serverName ?? raw.name
  if (name !== undefined && (typeof name !== 'string' || !SERVER_NAME.test(name))) throw invalid('Use a valid MCP server name.')
  if (name !== undefined) checkCredentialLiteral(name)
  const transport = raw.transport ?? raw.type
  const remote = Object.hasOwn(raw, 'url')
  if ((raw.transport !== undefined && raw.type !== undefined && raw.transport !== raw.type)
    || (remote ? ![undefined, 'http', 'streamable-http'].includes(transport) : ![undefined, 'stdio'].includes(transport))) {
    throw invalid('Use stdio or streamable HTTP for the MCP transport.')
  }
  const ownKeys = [...(remote ? ['url', 'headers'] : ['command', 'args', 'env']), 'type', 'name', 'transport']
  if (Object.keys(raw).some(key => !ownKeys.includes(key))) throw invalid('This MCP definition mixes transports or uses unsupported fields.')
  const names = new Set()
  const details = remote ? http(raw.url, raw.headers, names) : stdio(raw.command, raw.args ?? [], raw.env, names)
  return { kind: 'mcp', sourceType: 'json', ...details, name: name ?? details.name, requirements: requirements(names) }
}

export function parseStoredMcp(config, name) {
  const inferred = mcpDefinition(config)
  return inferred.name === name ? inferred : mcpDefinition(config, name)
}

// JSON.parse accepts duplicate keys silently; reject them before choosing a server or transport.
function readJson(text) {
  let value
  try { value = JSON.parse(text) } catch { throw invalid('Use a valid MCP JSON definition.') }
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[{}[\]:]/g
  const stack = []
  let last = ''
  for (const [token] of text.matchAll(tokens)) {
    if (token === '{' || token === '[') {
      stack.push(token === '{' ? new Set() : null)
      if (stack.length > 10) throw invalid('The MCP JSON definition is nested too deeply.')
    } else if (token === '}' || token === ']') stack.pop()
    else if (token === ':') {
      const keys = stack.at(-1)
      const key = JSON.parse(last)
      if (keys.has(key)) throw invalid('The MCP JSON definition contains a duplicate key.')
      keys.add(key)
    }
    last = token
  }
  return value
}

function mcpJson(text) {
  const raw = readJson(text)
  if (!isObject(raw)) throw invalid('Use one MCP definition or a named server map.')
  if (!Object.hasOwn(raw, 'mcpServers') && !Object.hasOwn(raw, 'servers')) return mcpDefinition(raw)
  const map = raw.mcpServers ?? raw.servers
  if (Object.keys(raw).length !== 1 || !isObject(map)) throw invalid('Use one named MCP server map.')
  const entries = Object.entries(map)
  if (!entries.length || entries.length > MAX_SERVERS) throw invalid('Use a named MCP server map with 1 to 16 definitions.')
  const servers = entries.map(([name, definition]) => mcpDefinition(definition, name))
  if (servers.length === 1) return servers[0]
  const candidates = servers.map(({ name, source }) => ({ path: name, name, description: source }))
  return { kind: 'mcp', sourceType: 'json', source: 'MCP server definitions', candidates, servers }
}

export function selectMcpServer(input, path) {
  const selected = input?.servers?.find(({ name }) => name === path)
  if (!selected) throw invalid('Select one MCP server from the reviewed definitions.')
  return selected
}

function unwrap(input) {
  return input.trim()
    .replace(/^```(?:json|bash|sh|shell|text)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim()
    .replace(/^(?:please\s+)?(?:install|add)\s+(?:(?:the\s+)?(skill|mcp(?:\s+server)?|(?:dsh\s+)?plugin)\s*(?:[:：]|\s+from\b)?\s+|from\s+)?/i, (match, label) => label ? `${label.toLowerCase().split(' ').at(0) === 'dsh' ? 'plugin' : label.toLowerCase().split(' ')[0]} ` : '')
}

export function parseInstallInput(input, { kind } = {}) {
  if (typeof input !== 'string' || !input.trim() || input.length > MAX_INPUT) throw invalid('Enter one capability install source.')
  if (kind !== undefined && !['skill', 'mcp', 'plugin'].includes(kind)) throw invalid('Choose Skill, MCP, or Plugin.')
  let text = unwrap(input)
  const prefix = /^(skill|mcp|plugin)\b(?:\s*[:：]\s*|\s+)/i.exec(text)
  if (prefix) {
    const declared = prefix[1].toLowerCase()
    if (kind !== undefined && kind !== declared) throw invalid('The selected capability type does not match the install input.')
    kind = declared
    text = text.slice(prefix[0].length).trim()
  }
  if ((kind === undefined || kind === 'mcp') && (text.startsWith('{') || text.startsWith('['))) return mcpJson(text)
  if (CONTROL.test(text.replaceAll('\t', ''))) unsupportedShell()
  if (kind !== 'plugin' && /^https?:\/\//i.test(text)) {
    if (kind !== 'mcp' && (/^https:\/\/github\.com(?:[:/]|$)/i.test(text) || kind === 'skill')) return github(text)
    const names = new Set()
    return { kind: 'mcp', sourceType: 'url', ...http(text, undefined, names), requirements: requirements(names) }
  }
  const args = words(text)
  const stripped = args.map(arg => withoutRefs(normalizedValue(arg, new Set())))
  if (stripped.some(arg => /[;|<>`$()\\]/.test(arg) || (!/^(?:--?[\w.-]+=)?https?:\/\//i.test(arg) && arg.includes('&')))) unsupportedShell()
  if (/^(?:codex|claude|gemini|cursor|dsh|opencode)\s+mcp\b/i.test(text)) {
    throw invalid('External MCP configuration commands are not supported; paste the server definition or runner arguments.')
  }
  if ((kind === undefined || kind === 'skill') && ((args.length === 1 && /^https:\/\/github\.com(?:[:/]|$)/i.test(args[0])) || kind === 'skill')) {
    if (args.length === 1) return github(args[0])
  }
  if (kind === undefined || kind === 'skill') {
    const add = /^(?:npx (?:-y |--yes )?|pnpm dlx |npm exec (?:-y |--yes )?-- )skills add /i.exec(args.join(' '))
    if (add) {
      const pick = args.slice(add[0].trimEnd().split(' ').length)
      if (pick.length !== 1) throw invalid('Use a skills add command with one repository or skill directory.')
      const [source] = pick
      return github(/^[\w.-]+\/[\w.-]+$/.test(source) ? `https://github.com/${source}` : source)
    }
  }
  if (kind === 'skill') throw invalid('Use one GitHub repository or skill directory URL.')
  if ((kind === undefined || kind === 'plugin') && (DSH_INSTALL.test(text) || kind === 'plugin')) {
    const spec = DSH_INSTALL.test(text) ? args.slice(3) : args
    if (spec.length !== 1) throw invalid('Use exactly one npm plugin package spec.')
    return plugin(spec[0])
  }
  if (kind === undefined && args.length === 1 && /^(?:@[^/]+\/)?dsh-[a-z0-9]/.test(args[0])) return plugin(args[0])
  const names = new Set()
  if (args.length === 1 && /^https?:\/\//i.test(args[0])) {
    const details = http(args[0], undefined, names)
    return { kind: 'mcp', sourceType: 'url', ...details, requirements: requirements(names) }
  }
  if (/^(?:npm|npx|pnpm)(?:\.cmd)?$/.test(args[0] ?? '')) {
    return { kind: 'mcp', sourceType: 'command', ...stdio(args[0], args.slice(1), undefined, names), requirements: requirements(names) }
  }
  throw invalid('Use a GitHub skill URL, an MCP definition or runner command, or an npm plugin package spec.')
}

export function installInputFingerprint(source) {
  // A review source label omits private URL arguments; equality must include every structured field.
  const canonical = value => Array.isArray(value) ? value.map(canonical) : isObject(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, val]) => [key, canonical(val)]))
    : value
  return createHash('sha256').update(JSON.stringify(canonical(source))).digest('hex')
}
