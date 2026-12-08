import { matchProviderId } from './provider-logo-data.js'

const FAMILY_LABELS = {
  openai: 'GPT', anthropic: 'Claude', deepseek: 'DeepSeek', google: 'Gemini', xai: 'Grok',
  qwen: 'Qwen', kimi: 'Kimi', zhipu: 'GLM', minimax: 'MiniMax', mistral: 'Mistral', meta: 'Llama',
  doubao: 'Doubao', seed: 'Seed', xiaomi: 'MiMo', stepfun: 'StepFun', hunyuan: 'Hunyuan',
  yi: 'Yi', cohere: 'Cohere', devin: 'Devin', cursor: 'Cursor',
}

export function cloudModelFamily(model) {
  // Protocol IDs and the provider prefix in ref describe the connection, not the model.
  for (const text of [model?.cloudWireModel, model?.model, model?.id, model?.cloudOriginalName ?? model?.name]) {
    const family = matchProviderId({ model: text, prefer: 'model' })
    if (family !== null && Object.hasOwn(FAMILY_LABELS, family)) return family
  }
  return null
}

export function groupCloudModels(models) {
  const unique = new Map()
  for (const model of models ?? []) {
    if (typeof model?.id !== 'string' || model.id.trim() === '') continue
    const earlier = unique.get(model.id)
    if (!earlier || ((!earlier.name || earlier.name === model.id) && model.name && model.name !== model.id)) unique.set(model.id, model)
  }
  const groups = new Map()
  const other = { id: 'other', label: 'Other models', models: [] }
  for (const model of unique.values()) {
    const id = cloudModelFamily(model)
    if (id === null) { other.models.push(model); continue }
    if (!groups.has(id)) groups.set(id, { id, label: FAMILY_LABELS[id], models: [] })
    groups.get(id).models.push(model)
  }
  return other.models.length ? [...groups.values(), other] : [...groups.values()]
}
