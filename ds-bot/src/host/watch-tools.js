import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'
import { watchedWork } from './watch-signals.js'

const invalid = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
const textParameter = (description, required = false) => ({ type: 'string', description, ...(required ? { required: true } : {}) })

function memberOf(rt, id, botId) {
  const room = rt.roomOf(id)
  return !rt.groupVaultUnavailable?.() && room && room.private !== true && room.members?.includes(botId)
}

export function managedRuleAllowed(rt, rule, access) {
  const owner = rule.managedBy
  if (!owner) return true
  const bot = rt.botOf(owner)
  if (!access.includes(owner) || !bot || bot.private || bot.privacy || rule.botId !== owner
    || rule.conversationId || rule.destinations?.length || !['notify', 'context'].includes(rule.mode)) return false
  if (rule.source === 'room') return memberOf(rt, rule.roomId, owner)
  if (!['session', 'work', 'watchdog'].includes(rule.source) || rule.sourceBotId !== owner) return false
  if (!rule.workRef) return true
  const work = watchedWork(rt, rule)
  return work && (!work.roomId || memberOf(rt, work.roomId, owner))
}

export function installWatchTools(rt, { access, endpoint, view }) {
  const ownerOf = sid => {
    if (!sid || rt.groupOwners?.has(sid) || rt.taskOwners?.has(sid)) return undefined
    const owner = rt.chatOwners?.get(sid)
    const bot = owner && rt.botOf(owner)
    return bot && !bot.private && !bot.privacy && access().includes(owner) && rt.chatOf(owner) === sid ? owner : undefined
  }
  rt.canManageWatchesInSession = sid => ownerOf(sid) !== undefined
  const botOwner = exec => {
    const agent = exec.agent
    const sid = agent?.session?.id ?? agent?.id
    const owner = ownerOf(sid)
    const depth = Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0)
    const live = rt.live?.get(sid)
    if (!owner || depth !== 0
      || live?.info?.role === 'request' || live?.joined?.some(item => item.info?.role === 'request')) {
      throw invalid('Ask the user to enable Bot Watch management and use it from your main chat.')
    }
    return owner
  }
  const tool = (name, description, parameters, execute) => defineTool({
    name: 'momo_' + name, description, parameters, output,
    async execute(args, exec) {
      await rt.load()
      const owner = () => botOwner(exec)
      return JSON.stringify(await execute(args, owner))
    },
  })
  rt.teamTools?.push(
    tool('watch', 'At the user’s request, save an Inbox or context watch for your own activity or a group you belong to.', {
      name: textParameter('Watch name', true),
      source: { ...textParameter('Activity to watch', true), enum: ['session', 'work', 'watchdog', 'room'] },
      signal: textParameter('Optional activity filter: session (turn_done, idle, blocked, error, reply, part_switch), work (completed, blocked, failed, stale), room (message, member_done, goal_change, task_change)'),
      roomId: textParameter('Shared group ID for a room watch'),
      workRef: textParameter('Reference for your own known shared work'),
      mode: { ...textParameter('Inbox notification or context without waking'), enum: ['notify', 'context'] },
      intervalSec: { type: 'integer', description: 'Check every 30 to 86400 seconds' },
      staleAfterSec: { type: 'integer', description: 'Seconds before a work or turn is considered stalled' },
      once: { type: 'boolean', description: 'Stop after the first delivery' },
    }, async (args, owner) => {
      const input = {
        name: rt.redactSecrets?.(args.name) ?? args.name, source: args.source, signal: args.signal,
        roomId: args.roomId, workRef: args.workRef, mode: args.mode, intervalSec: args.intervalSec,
        staleAfterSec: args.staleAfterSec, once: args.once,
      }
      const result = await endpoint('watch-save', input, owner)
      return result.rules.at(-1)
    }),
    tool('unwatch', 'Remove a Watch that you created.', { id: textParameter('Watch ID', true) },
      async (args, owner) => { await endpoint('watch-delete', { id: args.id }, owner); return { removed: true } }),
    tool('list_watches', 'List the Watches that you created and can still access.', {}, (_args, owner) => view(owner()).rules),
    tool('read_event', 'Read an observation or delivery decision for one of your Watches.', { id: textParameter('Watch event or decision ID', true) },
      (args, owner) => endpoint('watch-read-event', { id: args.id }, owner)),
  )
}
