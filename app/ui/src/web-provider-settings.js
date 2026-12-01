import { t } from '../../../ds-bot/src/client/i18n.js'

export function webProviderMenu(descriptor, field, providers) {
  if (descriptor.ns !== 'web' || field.kind !== 'string' || field.path.length !== 1) return null
  const [key] = field.path
  const capability = key === 'searchProvider' ? 'search' : key === 'fetchProvider' ? 'fetch' : null
  if (!capability) return null

  const registered = providers?.[capability]
  const choices = (registered ?? []).map(provider => ({ value: provider.id, label: provider.title || provider.id }))
  const composed = descriptor.base?.[key] || ''
  const saved = descriptor.user?.[key] || ''
  const value = saved || (field.value === composed ? '' : field.value)
  const composedLabel = choices.find(option => option.value === composed)?.label ?? composed
  const defaultLabel = composedLabel ? `${t('Default')} (${composedLabel})` : t('Default')
  const options = [{ value: '', label: defaultLabel }, ...choices]
  if (value && !choices.some(option => option.value === value)) {
    const label = registered ? `${value} (${t('Unavailable')})` : value
    options.push({ value, label, disabled: true })
  }

  return {
    value,
    options,
    operation(next) {
      if (next === '') return { op: 'unset', path: field.path }
      if (choices.some(option => option.value === next)) return { op: 'set', path: field.path, value: next }
      return null
    },
  }
}
