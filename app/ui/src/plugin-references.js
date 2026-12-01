import { formatPluginMention, isPluginPackageName, nextPluginMention } from '@deepseek-ai/dsh-plugin-manager/grammar'

export { nextPluginMention }

function localized(value, lang) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  const entries = Object.entries(value)
  const language = String(lang ?? 'en').toLowerCase()
  for (const key of [language, language.split('-')[0], 'en']) {
    const found = entries.find(([name, text]) => name.toLowerCase() === key && typeof text === 'string')
    if (found) return found[1]
  }
  return entries.find(([, text]) => typeof text === 'string')?.[1] ?? ''
}

export function pluginMentionItems(bundles, query = '', lang = 'en') {
  const needle = query.trim().toLowerCase()
  return (Array.isArray(bundles) ? bundles : [])
    .filter(bundle => bundle?.installed === true && isPluginPackageName(bundle.name))
    .map(bundle => ({
      packageName: bundle.name,
      title: localized(bundle.meta?.title, lang) || bundle.name,
      description: localized(bundle.meta?.description, lang) || bundle.description || '',
      version: typeof bundle.version === 'string' ? bundle.version : '',
      enabled: bundle.enabled === true,
      location: typeof bundle.sourcePath === 'string' ? bundle.sourcePath : typeof bundle.source === 'string' ? bundle.source : '',
    }))
    .filter(row => needle === '' || [row.packageName, row.title, row.description].some(value => value.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.title.toLowerCase().startsWith(needle)) - Number(a.title.toLowerCase().startsWith(needle)) || a.packageName.localeCompare(b.packageName))
    .map(row => ({ ...row, insertText: `${formatPluginMention({ packageName: row.packageName, label: row.title })} ` }))
}
