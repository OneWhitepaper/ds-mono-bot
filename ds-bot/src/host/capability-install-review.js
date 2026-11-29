import { parseInstallInput } from './capability-install-input.js'

const MAX_TEXT = 2048
const REPARSE_LIMIT = 24_576
const MAX_REVIEW = 32_768
const MAX_ARGS = 64
const MAX_FIELDS = 32
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}]/gu

const invalid = message => Object.assign(new Error(message), { code: 'invalid' })
const notReviewable = () => invalid('This MCP source cannot be shown safely in the install review.')
const tooLong = () => invalid('This MCP source is too large to review. Shorten the definition.')

function isPlainObject(value) {
  return value !== null && typeof value === 'object'
    && [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

function checkKnownValue(text, redact) {
  if (redact === undefined) return
  let result
  try { result = redact(text) } catch { throw notReviewable() }
  if (result !== text) throw notReviewable()
}

function protect(text, redact) {
  if (typeof text !== 'string') throw notReviewable()
  if (text.length > MAX_TEXT) throw tooLong()
  checkKnownValue(text, redact)
  if (redact !== undefined && /%[\da-f]{2}|\+/i.test(text)) {
    const raw = text.replaceAll('+', ' ')
    let decoded
    try { decoded = decodeURIComponent(raw) } catch {
      // Decode each valid run even when an unrelated percent escape is malformed.
      decoded = raw.replace(/(?:%[\da-f]{2})+/gi, run => {
        try { return decodeURIComponent(run) } catch { return run }
      })
    }
    if (decoded !== text) checkKnownValue(decoded, redact)
  }
  return text
}

function valueMap(raw, protectValue) {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) throw notReviewable()
  const entries = Object.entries(raw)
  if (entries.length > MAX_FIELDS) throw tooLong()
  return Object.fromEntries(entries.map(([name, value]) => [protectValue(name), protectValue(value)]))
}

function validatedConfig(config, redact) {
  if (!isPlainObject(config)) throw notReviewable()
  const protectValue = value => protect(value, redact)
  const { transport } = config
  let data
  if (transport === 'stdio') {
    if (Object.keys(config).some(key => !['transport', 'command', 'args', 'env'].includes(key)) || !Array.isArray(config.args)) throw notReviewable()
    if (config.args.length > MAX_ARGS) throw tooLong()
    data = { transport, command: protectValue(config.command), args: Array.from(config.args, protectValue), env: valueMap(config.env, protectValue) }
  } else if (transport === 'streamable-http') {
    if (Object.keys(config).some(key => !['transport', 'url', 'headers'].includes(key))) throw notReviewable()
    data = { transport, url: protectValue(config.url), headers: valueMap(config.headers, protectValue) }
  } else throw notReviewable()

  const text = JSON.stringify(data)
  if (text.length > REPARSE_LIMIT) throw tooLong()
  // Use the same validation as source resolution, so a runtime config or a
  // malformed caller cannot display literal credentials in authentication fields.
  try { return parseInstallInput(text, { kind: 'mcp' }).config } catch { throw notReviewable() }
}

function visible(value, quoted = false) {
  const text = quoted ? JSON.stringify(value) : value.replaceAll('\\', '\\\\')
  return text.replace(INVISIBLE, char => {
    const point = char.codePointAt(0).toString(16)
    return point.length <= 4 ? `\\u${point.padStart(4, '0')}` : `\\u{${point}}`
  })
}

// Accept only the selected parser result, before runtime secret expansion.
// The caller must expose these rows only in a locally authenticated review.
export function capabilityInstallReview(parsed, { redact } = {}) {
  if (parsed?.kind !== 'mcp' || (!parsed.config && Array.isArray(parsed.candidates))) return []
  const config = validatedConfig(parsed.config, redact)
  const rows = config.transport === 'stdio'
    ? [{ label: 'Command', value: config.command }, { label: 'Arguments', value: config.args.map(arg => visible(arg, true)).join(' ') },
      ...Object.entries(config.env ?? {}).map(([name, value]) => ({ label: `Environment: ${name}`, value: visible(value) }))]
    : [{ label: 'URL', value: visible(config.url) },
      ...Object.entries(config.headers ?? {}).map(([name, value]) => ({ label: `Header: ${name}`, value: visible(value) }))]
  if (rows.reduce((size, { label, value }) => size + label.length + value.length, 0) > MAX_REVIEW) throw tooLong()
  for (const { label, value } of rows) {
    checkKnownValue(label, redact)
    checkKnownValue(value, redact)
  }
  return rows
}
