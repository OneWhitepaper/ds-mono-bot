import { t } from './i18n.js'

const pausedLabels = {
  approval: 'Paused for approval',
  question: 'Paused for an answer',
  'plan-review': 'Paused for plan review',
}

export function computerPausedLabel(entry) {
  const key = entry?.pausedFor
  return Object.hasOwn(pausedLabels, key) ? t(pausedLabels[key]) : undefined
}

export function computerIndicatorRows(live) {
  const bots = live.bots ?? {}
  const rows = (live.leases ?? []).filter(entry => !bots[entry.botId]?.pausedFor).map(entry => ({
    key: `${entry.botId}:${entry.kind}:${entry.appKey ?? ''}`,
    botId: entry.botId,
    app: entry.kind === 'foreground' ? t('In the foreground') : entry.appName,
    foreground: entry.kind === 'foreground',
  }))
  for (const [botId, entry] of Object.entries(bots)) {
    const paused = computerPausedLabel(entry)
    if (paused) rows.push({ key: `${botId}:paused`, botId, app: paused })
    else if (entry.waitingFor === 'user-idle') {
      rows.push({ key: `${botId}:waiting`, botId, waiting: true, app: t('waits for the computer') })
    }
  }
  return rows
}

export function hasComputerIndicator(live) {
  return (live?.leases?.length ?? 0) > 0 || Object.values(live?.bots ?? {}).some(
    entry => entry?.pausedFor || entry?.waitingFor === 'user-idle',
  )
}
