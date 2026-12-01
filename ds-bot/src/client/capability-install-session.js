import { createElement as h } from 'react'
import { CapabilityInstallDock } from './capability-install.js'
import { isLocalRoute } from './agent-routes.js'
import { conversationFor } from './sources.js'

export function installSessionTarget(roster, sessionId) {
  if (!roster.ready || !sessionId || roster.roomsById?.[sessionId]) return null
  if (roster.agentOf?.[sessionId] !== undefined) return sessionId
  const bot = roster.byId?.[sessionId]
  if (!bot || isLocalRoute(bot.model ?? bot.appliedModel)) return null
  const conversation = conversationFor(roster, sessionId)
  if (conversation?.archived || conversation?.sessionId !== sessionId) return null
  return sessionId
}

export function CapabilitySessionInstallDock({ sessionId, useRoster }) {
  const roster = useRoster(value => value)
  const target = installSessionTarget(roster, sessionId)
  return target ? h(CapabilityInstallDock, { key: target, sessionId: target, readOnly: Boolean(roster.readOnly), refreshKey: roster.capabilityInstallRevision }) : null
}
