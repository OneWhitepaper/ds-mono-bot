import { CAPTION_HEIGHT } from './window-frame.mjs'

const MAC_CAPTION_END = 88
const WINDOWS_CAPTION_WIDTH = 156

export function editorHeaderLayout(platform, fullscreen, bounds, width) {
  const shared = bounds.y < CAPTION_HEIGHT
  const windowControls = shared && !fullscreen
  return {
    height: CAPTION_HEIGHT,
    left: windowControls && platform === 'darwin' ? Math.max(0, MAC_CAPTION_END - bounds.x) : 0,
    right: windowControls && platform === 'win32' ? Math.max(0, bounds.x + bounds.width + WINDOWS_CAPTION_WIDTH - width) : 0,
    draggable: windowControls && (platform === 'darwin' || platform === 'win32'),
  }
}

// Runs in the embedded page. All tabs, title editing, and menus stay owned by
// ComfyUI, and its height variable keeps the canvas and sidebar below the bar.
export function applyEditorHeader(layout, origin) {
  if (location.origin !== origin) return
  const { height, left, right, draggable, accountLabel, handoffLabel, agentLabel, agentOpen } = layout
  const style = document.getElementById('momo-comfyui-header') ?? document.createElement('style')
  style.id = 'momo-comfyui-header'
  if (!style.isConnected) document.head.append(style)
  const bar = '[data-testid="topbar-workflow-tabs"]'
  const tab = '[data-testid="workflow-tab"]'
  const tabButton = `:is([role="tab"], .p-togglebutton:has(${tab}))`
  const newTab = '.new-blank-workflow-button'
  const actions = '[data-testid="integrated-tab-bar-actions"]'
  const account = 'button[data-momo-editor-account]'
  const handoff = 'button[data-momo-editor-handoff]'
  const agentSeparator = '[data-testid="agent-entry-separator"]'
  const agent = 'button[data-momo-editor-agent]'
  const momoButtons = `:is(${account}, ${handoff}, ${agent})`
  const accountToolbar = `:is(${actions}, [data-testid="top-menu-actionbars"])`
  const upstreamAccount = 'button:is([data-testid="login-button"], [data-testid="current-user-button"])'
  const controls = `:is(${tabButton}, ${newTab}, ${actions} :is(button, a).bg-transparent)`
  style.textContent = `
    :root { --workflow-tabs-height: ${height}px !important; }
    ${bar} {
      box-sizing: border-box;
      padding-left: ${left + 8}px;
      padding-right: ${right + 8}px;
      align-items: center;
      background: var(--momo-header-background, var(--secondary-background, var(--comfy-menu-bg)));
      border-bottom: 1px solid var(--momo-header-line, var(--border-default, var(--interface-stroke)));
      box-shadow: none;
      -webkit-app-region: ${draggable ? 'drag' : 'no-drag'};
    }
    ${bar} > .workflow-tabs-container {
      align-items: center;
      margin-inline-end: 12px;
      background: transparent;
    }
    ${bar} :is(.workflow-tabs-scroll, [data-testid="workflow-tab-strip"], ${actions}, button, a, input, [role="tab"]) {
      -webkit-app-region: no-drag;
    }
    ${bar} ${tab} { align-self: center; height: 32px; margin-block: 0; }
    ${bar} ${tabButton} { height: 32px; font-size: 13px; }
    ${bar} ${newTab} { align-self: center; height: 32px; width: 32px; }
    ${bar} ${controls} {
      border-radius: var(--momo-header-radius, 10px);
      background: transparent;
      color: var(--muted-foreground, var(--descrip-text));
    }
    ${bar} ${controls}:hover {
      background: var(--momo-header-hover, var(--accent));
      color: var(--base-foreground, var(--fg-color));
    }
    ${bar} ${tabButton}:is([aria-selected="true"], [data-state="active"], .p-togglebutton-checked),
    ${bar} ${actions} :is(button, a).bg-transparent:is([aria-expanded="true"], [aria-pressed="true"], [data-state="open"]) {
      background: var(--momo-header-active, var(--secondary-background));
      color: var(--base-foreground, var(--fg-color));
    }
    ${bar} ${tabButton} > .p-togglebutton-content {
      background: transparent;
      color: inherit;
      box-shadow: none;
    }
    ${bar} ${actions} [data-testid="login-button"] > span.bg-secondary { background: transparent; }
    ${bar} ${controls}:focus-visible {
      outline: 2px solid var(--ring, var(--focus-color));
      outline-offset: -2px;
    }
    ${bar} ${actions} { align-items: center; }
    ${accountToolbar} ${account} + ${upstreamAccount} { display: none !important; }
    ${agentLabel ? `${accountToolbar} ${agentSeparator},
    ${accountToolbar} ${agentSeparator} + button { display: none !important; }` : ''}
    ${accountToolbar} ${momoButtons} {
      flex: none;
      height: 32px;
      padding: 0 8px;
      border: 0;
      border-radius: var(--momo-header-radius, 10px);
      background: transparent;
      color: var(--muted-foreground, var(--descrip-text));
      font: 500 13px/1 system-ui, sans-serif;
      white-space: nowrap;
      cursor: pointer;
      -webkit-app-region: no-drag;
    }
    ${accountToolbar} ${agent} {
      box-shadow: inset 0 0 0 1px var(--momo-header-line, var(--border-default, var(--interface-stroke)));
      padding-inline: 10px;
    }
    ${accountToolbar} ${agent}[aria-expanded="true"] {
      background: var(--momo-header-active, var(--secondary-background));
      color: var(--base-foreground, var(--fg-color));
    }
    ${accountToolbar} ${momoButtons}:hover {
      background: var(--momo-header-hover, var(--accent));
      color: var(--base-foreground, var(--fg-color));
    }
    ${accountToolbar} ${momoButtons}:focus-visible {
      outline: 2px solid var(--ring, var(--focus-color));
      outline-offset: -2px;
    }
    #graph-canvas-container:not(:has(> div > ${bar})) > div.pointer-events-none.absolute.flex-col {
      box-sizing: border-box;
      padding-top: ${draggable ? height : 0}px;
    }
    #graph-canvas-container:not(:has(> div > ${bar}))::before {
      content: "";
      position: absolute;
      inset: 0 0 auto;
      z-index: 1;
      height: ${draggable ? height : 0}px;
      background: var(--momo-header-background, var(--secondary-background, var(--comfy-menu-bg)));
      -webkit-app-region: ${draggable ? 'drag' : 'no-drag'};
      pointer-events: none;
    }
  `

  const observing = style.hasAttribute('data-momo-header-actions')
  style.dataset.accountLabel = accountLabel ?? ''
  style.dataset.handoffLabel = handoffLabel ?? ''
  style.dataset.agentLabel = agentLabel ?? ''
  style.dataset.agentOpen = String(Boolean(agentOpen))
  if (!observing && !accountLabel && !handoffLabel && !agentLabel) return

  const headerButton = (selector, marker, label, parent) => {
    let button = document.querySelector(selector)
    if (!label || !parent) {
      button?.remove()
      return null
    }
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.setAttribute(marker, '')
    }
    if (button.textContent !== label) button.textContent = label
    return button
  }

  const syncButtons = () => {
    const integrated = document.querySelector(actions)
    const accountSource = integrated
      ? integrated.querySelector(upstreamAccount)
      : document.querySelector(`${accountToolbar} ${upstreamAccount}`)
    const accountParent = accountSource?.parentElement ?? integrated
    const accountButton = headerButton(account, 'data-momo-editor-account', style.dataset.accountLabel, accountParent)
    accountButton?.setAttribute('aria-haspopup', 'dialog')
    if (accountButton && accountSource) {
      if (accountSource.previousElementSibling !== accountButton) accountSource.before(accountButton)
    } else if (accountButton && accountButton.parentElement !== accountParent) {
      accountParent.prepend(accountButton)
    }

    const separator = document.querySelector(`${accountToolbar} ${agentSeparator}`)
    const handoffParent = separator?.parentElement ?? integrated ?? accountParent ?? document.querySelector(accountToolbar)
    const handoffButton = headerButton(handoff, 'data-momo-editor-handoff', style.dataset.handoffLabel, handoffParent)
    const agentButton = headerButton(agent, 'data-momo-editor-agent', style.dataset.agentLabel, handoffParent)
    handoffButton?.setAttribute('aria-haspopup', 'dialog')
    agentButton?.setAttribute('aria-expanded', style.dataset.agentOpen)
    const end = separator ?? null
    if (agentButton && (agentButton.parentElement !== handoffParent || agentButton.nextElementSibling !== end)) {
      handoffParent.insertBefore(agentButton, end)
    }
    const beforeAgent = agentButton ?? end
    if (handoffButton && (handoffButton.parentElement !== handoffParent || handoffButton.nextElementSibling !== beforeAgent)) {
      handoffParent.insertBefore(handoffButton, beforeAgent)
    }
  }
  syncButtons()
  if (!observing) {
    style.setAttribute('data-momo-header-actions', '')
    new MutationObserver(syncButtons).observe(document.body, { childList: true, subtree: true })
  }
}
