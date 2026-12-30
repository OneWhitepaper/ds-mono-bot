import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { SelectMenu } from '../../../ds-bot/src/client/select-menu.js'

// Localized display metadata for DSH's shipped presets (when a preset omits custom copy).
const BUILTIN_PRESET_COPY = {
  chat: {
    name: 'Chat mode',
    description: 'Ask questions, search the web, and read links. Chat has no file or terminal access.',
  },
  standard: {
    name: 'Standard mode',
    description: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
  },
  ptc: {
    name: 'PTC mode',
    description: 'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
  },
  minimal: {
    name: 'Minimal mode',
    description: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
  },
  cordis: {
    name: 'Creator mode',
    description: 'Customize the engine through conversation. Write host plugins, tools, or custom modes; use Appearance or ui-plugins for desktop themes and UI.',
  },
}

export const isBuiltInPreset = preset => preset?.name === undefined && Object.prototype.hasOwnProperty.call(BUILTIN_PRESET_COPY, preset?.id)

export function presetDisplayCopy(preset) {
  if (isBuiltInPreset(preset)) {
    const copy = BUILTIN_PRESET_COPY[preset.id]
    return { name: t(copy.name), description: t(copy.description) }
  }
  return {
    name: preset?.name || preset?.id || '',
    description: preset?.description || t('No description.'),
  }
}

export function visiblePresets(data) {
  const roster = data?.presets ?? []
  const chat = Number.isInteger(data?.chatRevision) ? roster.find(row => row.id === 'chat' && isBuiltInPreset(row)) : undefined
  const chatEnabled = chat?.isDefault || data?.chatEnabled === true
  return { chat, chatEnabled, presets: chat && !chatEnabled ? roster.filter(row => row !== chat) : roster }
}

// A settings change can move a blank task to the new default. Imported
// conversations may still offer a choice, but only a user pick changes them.
function nextDefault(previous, next) {
  if (!previous || !next?.selectable || !next.blank || previous.current?.id !== next.current?.id) return
  const current = next.current?.id
  const options = visiblePresets(next).presets
  const target = options.find(row => row.isDefault && !row.broken)
  if (!target || target.id === current) return
  const changed = previous.presets?.find(row => row.isDefault)?.id !== target.id
  const hidden = visiblePresets(previous).presets.some(row => row.id === current) && !options.some(row => row.id === current)
  if (changed || hidden) return target.id
}

export function AgentSessionMode({ sessionId, useSessionStatus, readOnly, settingsOpen, feed, actions }) {
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const [data, setData] = useState(null)
  const [saving, setSaving] = useState(false)
  const lastRoster = useRef(null)
  const request = useRef(null)
  const wasOpen = useRef(false)
  const writing = useRef(false)

  useEffect(() => {
    const closedSettings = wasOpen.current && !settingsOpen
    wasOpen.current = settingsOpen
    const refresh = async (sync = false) => {
      if (writing.current || settingsOpen) return
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      try {
        const next = await call('engine-presets-session', { sessionId }, controller.signal)
        if (controller.signal.aborted) return
        const target = sync && !readOnly && !running && nextDefault(lastRoster.current, next)
        lastRoster.current = next
        setData(next)
        if (target) void select(target, next.current?.id, true)
      } catch (error) {
        if (!controller.signal.aborted && sync) actions.reportError?.(error, 'agent-preset')
      }
    }
    void refresh(closedSettings)
    const off = feed?.on?.((event, payload) => {
      if (event === 'hello' || (event === 'agent-controls' && payload?.sessionId === sessionId)) void refresh()
    })
    return () => {
      request.current?.abort()
      off?.()
    }
  }, [sessionId, feed, settingsOpen, readOnly, running])

  async function select(id, previous, syncDefault = false) {
    if (writing.current || readOnly || running || id === previous) return
    writing.current = true
    setSaving(true)
    request.current?.abort()
    try {
      const next = await call('engine-presets-session-select', { sessionId, id, ...(syncDefault ? { syncDefault, previous } : {}) })
      lastRoster.current = next
      setData(next)
    } catch (error) {
      actions.reportError?.(error, 'agent-preset')
    } finally {
      writing.current = false
      setSaving(false)
    }
  }

  if (!data?.available) return null
  const display = presetDisplayCopy(data.current)
  const title = [display.name, display.description].filter(Boolean).join(' · ')
  const label = display.name ? t('Agent preset: {preset}', { preset: display.name }) : t('Agent preset')
  const style = { maxWidth: 'min(22vw, 160px)' }
  if (!data.selectable || readOnly || running) {
    return display.name ? h('span', { className: 'dsb-classic-bar-title', title, style, 'aria-label': label }, display.name) : null
  }
  const options = visiblePresets(data).presets.filter(row => !row.broken).map(row => {
    const copy = presetDisplayCopy(row)
    return { value: row.id, label: copy.name, title: copy.description }
  })
  if (!options.some(option => option.value !== data.current?.id)) return null
  return h('span', { style }, h(SelectMenu, {
    label, title, variant: 'compact', options, disabled: saving, value: data.current?.id,
    placeholder: display.name || label, onChange: id => void select(id, data.current?.id),
  }))
}
