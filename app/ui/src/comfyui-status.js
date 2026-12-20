import { dateLocale } from '../../../ds-bot/src/client/i18n.js'
import { comfyText as text } from './comfyui-copy.js'

export const COMFYUI_PAGE = 'comfyui'

export function comfyEditorInstances(data) {
  if (!data?.enabled) return []
  const external = (data.instances ?? []).filter(item => item.kind === 'external').map(item => item.id)
  return data.runtime?.managed?.installed ? ['managed', ...external] : external
}

const runtimeStates = {
  missing: 'Not installed', paused: 'Download paused', installing: 'Installing', downloading: 'Downloading', verifying: 'Verifying', extracting: 'Extracting',
  initializing: 'Initializing', checking: 'Checking', starting: 'Starting', ready: 'Ready', stopped: 'Stopped', running: 'Running',
  error: 'Failed', cancelled: 'Cancelled',
}
export const runtimeActive = new Set(['installing', 'downloading', 'verifying', 'extracting', 'initializing', 'checking', 'starting'])
export const runtimeState = value => text(runtimeStates[value] ?? 'Unavailable')

export function prettyBytes(value) {
  if (!Number.isFinite(value) || value < 0) return ''
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const power = value > 0 ? Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024))) : 0
  return new Intl.NumberFormat(dateLocale(), { maximumFractionDigits: 1 }).format(value / 1024 ** power) + ' ' + units[power]
}
