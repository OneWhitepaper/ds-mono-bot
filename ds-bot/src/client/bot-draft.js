// Plain helpers for the Create Bot form and the Runs on card, kept free of React so tests can load them.
import { agentAvatar, isLocalRoute, modelsFor, routeOf } from './agent-routes.js'
import { t } from './i18n.js'
import { adjustableCloudAlternative } from '../shared/cloud-model-routes.js'

export function freshBotName(roster, base = 'New Bot') {
  const taken = new Set(roster.bots.map(bot => bot.name.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  let index = 2
  while (taken.has(`${base.toLowerCase()} ${index}`)) index += 1
  return `${base} ${index}`
}

// The form starts on the team default model from settings when it is served, then
// the DSH default, else the first visible one. A local agent is never a start: it is chosen.
export function startModel(roster) {
  const usable = modelsFor(roster.models).filter(model => model.needsKey !== true)
  const configured = Object.hasOwn(roster, 'profileDefaultModel') ? roster.profileDefaultModel : roster.defaultModel
  const explicit = usable.find(model => model.ref === roster.prefs?.defaultBotModel) ?? usable.find(model => model.ref === configured)
  if (explicit) return explicit.ref
  const fallback = usable.find(model => !model.pickerHidden)
  return (adjustableCloudAlternative(fallback, usable) ?? fallback)?.ref ?? ''
}

// A chosen model is always sent: the host fixes it on the Bot at creation.
// An omitted Agent preset inherits the team default; null opts out of inheritance.
export function createPayload({ name, look, image, model, effort, brief, role, instructions, workDir, extraDirs = [], agentPreset, ownLook = false, sectionId, pickModel = false }) {
  // An abot with no character of its own starts with its engine's badge.
  const badge = !image && !ownLook && isLocalRoute(model) ? agentAvatar(String(model).split('/')[0]) : undefined
  const payload = { name, color: look.color, avatar: image ? { shape: look.shape, image } : badge !== undefined ? { shape: look.shape, image: badge.image } : { shape: look.shape } }
  if (model) payload.model = model
  else if (pickModel) payload.pickModel = true
  if (effort !== undefined) payload.effort = effort
  if (brief) payload.brief = brief
  const cleanRole = String(role ?? '').trim()
  if (cleanRole) payload.role = cleanRole
  const cleanInstructions = String(instructions ?? '').trim()
  if (cleanInstructions) payload.instructions = cleanInstructions
  const folder = typeof workDir === 'string' ? workDir.trim() : ''
  if (folder) payload.workDir = folder
  const extras = [...new Set(extraDirs.map(path => path.trim()).filter(path => path && path !== folder))]
  if (extras.length > 0) payload.extraDirs = extras
  if (agentPreset !== undefined) payload.agentPreset = agentPreset
  if (sectionId) payload.sectionId = sectionId
  return payload
}

// A Bot that wears its old CLI's logo changes it along; a picture of its own stays.
export function avatarAfter(bot, target) {
  const worn = bot.engine === undefined ? undefined : agentAvatar(bot.engine)?.image
  if (worn === undefined || bot.avatar?.image !== worn) return {}
  const { image: _worn, ...rest } = bot.avatar
  const logo = isLocalRoute(target) ? agentAvatar(routeOf(target))?.image : undefined
  if (logo !== undefined) return { avatar: { ...rest, image: logo } }
  return { avatar: Object.keys(rest).length > 0 ? rest : null }
}

// What the change does to this Bot, in the words the confirmation shows.
export function runModeNotes({ bot, roster, target, agent }) {
  const groups = (roster.rooms ?? []).filter(room => room.members?.includes(bot.id)).length
  const notes = [groups === 0
    ? t('Its own chat starts a new part with a handoff before the next turn.')
    : t('Its own chat and {count} group chats each start a new part with a handoff before the next turn.', { count: groups })]
  notes.push(t('Earlier messages stay readable. Its memory and instructions stay the same.'))
  if (!isLocalRoute(target)) return notes
  if ((bot.capabilities ?? []).length > 0) notes.push(t('Its shared MCP servers and skills do not reach a local agent.'))
  if (agent?.signedIn === false) notes.push(t('{agent} is not signed in. Test the CLI connection before sending a message.', { agent: agent.name }))
  if (bot.private === true) notes.push(t('The privacy rules of a private Bot do not cover the tools of a local agent.'))
  return notes
}
