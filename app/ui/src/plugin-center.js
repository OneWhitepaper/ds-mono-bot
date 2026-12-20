import { createElement as h, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { CapabilityCenter } from '../../../ds-bot/src/client/capability-center.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { PluginsPage } from '../../../ds-bot/src/client/plugins-page.js'
import { SettingRow, SettingSection } from '../../../ds-bot/src/client/ui/controls.js'
import { ComfyUIPage } from './comfyui-page.js'
import { COMFYUI_PAGE } from './comfyui-status.js'
import { PluginCenterPlugins } from './engine-settings.js'
import { PluginCenterNav } from './plugin-center-nav.js'

const rosterSnapshot = snapshot => snapshot

export function PluginCenterPage({
  kind, onSelect, compact, shortcutsTarget, useRoster, actions,
  currentSessionId, surfaceMode, onStartPresetCreator, onOpenComfySource,
  comfy, comfyManagement, onManageComfy, onOpenComfyEditor,
}) {
  const roster = useRoster(rosterSnapshot)
  const pluginPane = kind === 'plugins'
  const comfyPane = kind === COMFYUI_PAGE
  const scroll = useRef(null)
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [kind])
  const [pluginNavigation, setPluginNavigation] = useState(null)
  const openPlugins = useCallback(() => onSelect('plugins'), [onSelect])
  const managePlugin = useCallback((id, owner) => {
    const target = owner === 'plugin' ? (id === 'browser' ? 'bot-browser' : 'bot') : 'installed'
    setPluginNavigation(previous => ({ target, key: (previous?.key ?? 0) + 1 }))
    openPlugins()
  }, [openPlugins])
  const renderBotPlugins = useCallback(({ initialFilter } = {}) => h(PluginsPage, {
    key: initialFilter ?? 'all',
    roster,
    actions,
    Section: SettingSection,
    Row: SettingRow,
    initialFilter,
    ownWindow: true,
  }), [roster, actions])

  return h('section', { ref: scroll, className: 'dsb-plugin-center-scroll', 'data-plugin-center': '', 'aria-label': t('Plugin management') },
    h('div', { className: 'dsb-plugin-center-inner' },
      compact && h(PluginCenterNav, { kind, onSelect, compact: true }),
      h('div', { hidden: !pluginPane }, h(PluginCenterPlugins, {
        readOnly: Boolean(roster.readOnly),
        surfaceMode,
        active: pluginPane,
        subTarget: pluginNavigation?.target,
        navigationKey: pluginNavigation?.key,
        renderBotPlugins,
        onStartPresetCreator,
        shortcutsTarget,
        onOpenPlugins: openPlugins,
        comfy,
        comfyActive: comfyPane,
        onManageComfy,
        onOpenComfyEditor,
      })),
      comfyPane && comfy ? h(ComfyUIPage, {
        key: comfyManagement?.key,
        plugin: comfy, readOnly: Boolean(roster.readOnly), onBack: openPlugins, onOpenSource: onOpenComfySource,
        onOpenEditor: onOpenComfyEditor, management: comfyManagement,
      }) : !pluginPane ? h(CapabilityCenter, {
        roster,
        actions,
        currentSessionId,
        surfaceMode,
        presentation: 'desktop-center',
        selectedKind: kind,
        onKindChange: onSelect,
        onManagePlugin: managePlugin,
      }) : null))
}
