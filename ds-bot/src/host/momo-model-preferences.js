export const IMAGE_API = 'image-generation'

const maxLocalTokens = 10_000_000
const commonFields = ['displayName', 'visible']
const chatFields = [...commonFields, 'contextWindow', 'maxTokens', 'effort', 'imageInput']
const positiveTokens = value => Number.isSafeInteger(value) && value > 0 && value <= maxLocalTokens
const validLabel = value => typeof value === 'string' && value.length <= 120 && !/\p{Cc}/u.test(value)
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const effortValue = (model, level) => model.reasoningEfforts && Object.hasOwn(model.reasoningEfforts, level) ? model.reasoningEfforts[level] : undefined

export const preferenceKey = (model, catalog) => JSON.stringify([catalog.version ?? 1, model.api, model.id])
const wire = model => model.model ?? model.id

export function parseModelPreferences(value, model) {
  if (value === null) return null
  const fields = model.api === IMAGE_API ? commonFields : chatFields
  if (!record(value) || Object.keys(value).some(key => !fields.includes(key))) return false
  const out = {}
  for (const key of Object.keys(value)) {
    const input = value[key]
    if (key === 'displayName') {
      if (!validLabel(input) || !input.trim()) return false
      out[key] = input.trim()
    } else if (key === 'visible' || key === 'imageInput') {
      if (typeof input !== 'boolean' || key === 'imageInput' && input && !model.input?.includes('image')) return false
      out[key] = input
    } else if (key === 'effort') {
      const mapped = typeof input === 'string' ? effortValue(model, input) : undefined
      if (mapped === undefined) return false
      out.effort = input
      out.effortValue = mapped
    } else {
      if (!positiveTokens(input) || input > (model[key] ?? Infinity)) return false
      out[key] = input
    }
  }
  if (out.maxTokens > (out.contextWindow ?? model.contextWindow ?? Infinity)) return false
  return Object.keys(out).length > 0 ? { wire: wire(model), values: out } : null
}

export function effectiveModelPreferences(entry, model) {
  const value = entry?.values
  if (entry?.wire !== wire(model) || !record(value)) return
  const out = {}
  if (validLabel(value.displayName) && value.displayName.trim()) out.displayName = value.displayName.trim()
  if (typeof value.visible === 'boolean') out.visible = value.visible
  if (model.api !== IMAGE_API) {
    if (positiveTokens(value.contextWindow)) out.contextWindow = Math.min(value.contextWindow, model.contextWindow ?? Infinity)
    if (positiveTokens(value.maxTokens)) out.maxTokens = Math.min(value.maxTokens, model.maxTokens ?? Infinity, out.contextWindow ?? model.contextWindow ?? Infinity)
    if (typeof value.effort === 'string') {
      const mapped = effortValue(model, value.effort)
      if (mapped !== undefined && mapped === value.effortValue) out.effort = value.effort
    }
    if (value.imageInput === false || value.imageInput === true && model.input?.includes('image')) out.imageInput = value.imageInput
  }
  if (Object.keys(out).length > 0) return out
}

export function restrictModel(model, prefs) {
  if (!prefs) return model
  const { contextWindow, maxTokens, imageInput } = prefs
  const out = { ...model }
  if (contextWindow !== undefined) {
    out.contextWindow = contextWindow
    if (out.maxTokens > contextWindow) out.maxTokens = contextWindow
  }
  if (maxTokens !== undefined) out.maxTokens = maxTokens
  if (imageInput === false) out.input = ['text']
  return out
}
