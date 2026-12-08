// The Agent's text sidebar gives the reading pane more room on compact windows.
// Keep the stored width intact so widening the window restores the user's choice.
export function agentSidebarWidth(savedWidth, viewport) {
  return Math.min(savedWidth, Math.max(188, Math.round(viewport * 0.182)))
}
