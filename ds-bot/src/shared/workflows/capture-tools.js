import { bareToolName } from '../meta-tools.js'

const administration = /^(?:(?:request|read|write|list|delete|set|store|reveal|unlock|refresh)_secret(?:s|_|$)|secret(?:s|_|$)|api_(?:token|config)|(?:create|update|delete)_(?:bot|group)$|delete_section$|(?:set|grant|revoke)_(?:permission|credential)|capability_install(?!_status$)|connector_(?:configure|authorize)|(?:group_)?schedule_(?:create|edit|delete)|(?:install|remove)_plugin$)/i

export function blocksWorkflowCapture(name) {
  return administration.test(name) || administration.test(bareToolName(name))
}

// The installer status call only observes setup. Pair its events, but never put
// its arguments, catalog or result into a reusable step.
export function isWorkflowControlTool(name) {
  const bare = bareToolName(name)
  return bare.toLowerCase() === 'capability_install_status'
    || /^(?:workflow(?:_|$)|(?:save|run|read)_workflow$|list_workflows$)/.test(bare)
}
