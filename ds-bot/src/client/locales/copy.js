import { MOMO_COPY } from './momo-copy.js'
import { ACCOUNT_COPY } from './account-copy.js'
import { AGENT_WORK_COPY } from './agent-work.js'
import { TRAJECTORY_COPY } from './trajectory-copy.js'
import { IMAGE_GENERATION_COPY } from './image-generation-copy.js'

// The installer appends the version notice to the status in one host message.
const versionNote = 'The MCP runner package version is not pinned.'
const runnerMessages = [
  'Package install scripts are disabled for MCP runners.',
  'Saved. Session availability is not confirmed.',
  'The MCP server is connected and its tools are executable in this conversation.',
  'The MCP client started, but the conversation did not expose executable tools from this installation.',
  'The installed MCP server could not connect in this conversation.',
]

export function localeCopy(lang) {
  const copy = { ...MOMO_COPY[lang], ...AGENT_WORK_COPY[lang], ...ACCOUNT_COPY[lang], ...TRAJECTORY_COPY[lang], ...IMAGE_GENERATION_COPY[lang] }
  for (const message of runnerMessages) copy[`${message} ${versionNote}`] = `${copy[message]} ${copy[versionNote]}`
  return copy
}
