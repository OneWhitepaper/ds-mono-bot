import { conversationsOf } from './sources.js'
import { inboxSummary, inboxTag } from '../shared/inbox-text.js'
import { t } from './i18n.js'
import { agentSessionOwner, inboxSourceKey } from './agent-work-model.js'

export function inboxHistory(roster) {
  return (roster.inbox?.history ?? []).flatMap(record => {
    const bot = roster.byId?.[record.botId] ?? roster.bots?.find(bot => bot.id === record.botId)
    const room = roster.roomsById?.[record.roomId] ?? roster.rooms?.find(room => room.id === record.roomId)
    const agent = record.agentId ? agentSessionOwner(roster, record.sessionId, record.agentId) : undefined
    if (record.roomId && !room) return []
    if (!bot && !room && !agent) return []
    const conversation = bot ? conversationsOf(bot).find(row => row.sessionId === record.sessionId || row.id === record.sessionId || row.parts?.includes(record.sessionId)) : undefined
    return [{ ...record, key: `${record.id}:${record.resolvedAt}`, bot, room, agent, conversation,
      name: room?.name ?? agent?.name ?? bot?.name ?? '', title: conversation?.title ?? room?.name ?? agent?.name ?? bot?.name ?? '',
      state: 'finished', at: record.resolvedAt, preview: inboxTag(record), unread: false,
      unavailable: !room && !conversation && !agent, archived: conversation?.archived === true }]
  }).sort((a, b) => b.resolvedAt - a.resolvedAt)
}

export function filterInbox(rows, { query = '', source = 'all', state = 'all', roster = {} } = {}) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter(row => {
    if (source !== 'all' && inboxSourceKey(row) !== source) return false
    if (state !== 'all' && row.state !== state) return false
    if (terms.length === 0) return true
    const text = [row.name, row.title, row.preview, row.text, row.kind ? t(inboxTag(row)) : '',
      row.kind ? inboxSummary(row, t) : '', roster.byId?.[row.botId]?.name, roster.roomsById?.[row.roomId]?.name,
      row.agentId ? agentSessionOwner(roster, row.sessionId, row.agentId)?.name : '']
      .filter(Boolean).join(' ').toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  })
}

export function inboxOverview(rows) {
  const sort = list => [...list].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
  const pinned = sort(rows.filter(row => row.pinned))
  const active = sort(rows.filter(row => !row.pinned && row.state !== 'finished'))
  const finished = sort(rows.filter(row => !row.pinned && row.state === 'finished' && (row.turn >= 0 || row.preview))).slice(0, 10)
  return [['Pinned conversations', pinned], ['Active conversations', active], ['Recently finished', finished]].filter(([, rows]) => rows.length)
}
