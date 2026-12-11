// The Agent's text sidebar gives the reading pane more room on compact windows.
// Keep the stored width intact so widening the window restores the user's choice.
export function agentSidebarWidth(savedWidth, viewport) {
  return Math.min(savedWidth, Math.max(188, Math.round(viewport * 0.182)))
}

// Keep the fixed tool strip out of the available width passed to the resizable conversation list.
export function toolRailWidth(viewport) {
  return viewport <= 590 ? 46 : 52
}

export function desktopSidebarMetrics(savedWidth, viewport, agent, narrow = viewport <= 768) {
  const leadingWidth = toolRailWidth(viewport)
  const available = Math.max(0, viewport - leadingWidth)
  const sidebarWidth = narrow
    ? Math.min(savedWidth, Math.max(264, Math.round(available * 0.84)))
    : agent ? agentSidebarWidth(savedWidth, viewport) : Math.min(savedWidth, Math.max(264, available - 420))
  return { viewport: narrow ? Math.min(available, 680) : available, sidebarWidth, leadingWidth }
}
