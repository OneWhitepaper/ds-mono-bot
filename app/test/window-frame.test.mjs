import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CAPTION_HEIGHT, TITLEBAR_HEIGHT, cssColor, frameOptions, framelessOn, keepVibrancy, materialOf, nativeThemeSource } from '../src/window-frame.mjs'

test('Mica only on Windows 11 22H2 and later, the vibrancy on macOS', () => {
  assert.equal(materialOf('win32', '10.0.22621'), 'mica')
  assert.equal(materialOf('win32', '10.0.26100'), 'mica')
  assert.equal(materialOf('win32', '10.0.22000'), undefined)
  assert.equal(materialOf('win32', '10.0.19045'), undefined)
  assert.equal(materialOf('darwin', '25.0.0'), 'vibrancy')
  assert.equal(materialOf('linux', '6.8.0'), undefined)
})

test('Windows and macOS draw the page under their window controls; Linux keeps its title bar', () => {
  assert.equal(framelessOn('win32'), true)
  assert.equal(framelessOn('darwin'), true)
  assert.equal(framelessOn('linux'), false)
  const caption = { color: '#f9fafb', symbolColor: '#0f1115' }
  assert.deepEqual(frameOptions('win32', 'mica', caption), { titleBarStyle: 'hidden', titleBarOverlay: { height: CAPTION_HEIGHT, ...caption }, backgroundMaterial: 'mica' })
  assert.deepEqual(frameOptions('win32', undefined, caption), { titleBarStyle: 'hidden', titleBarOverlay: { height: CAPTION_HEIGHT, ...caption } })
  const mac = frameOptions('darwin', 'vibrancy', caption)
  assert.equal(mac.titleBarStyle, 'hidden')
  assert.equal(mac.vibrancy, 'sidebar')
  assert.equal(mac.titleBarOverlay, undefined)
  // The 14 px traffic lights sit in the middle of the band.
  assert.equal(mac.trafficLightPosition.y * 2 + 14, CAPTION_HEIGHT)
  assert.deepEqual(frameOptions('linux', undefined, caption), {})
})

test('the main title bar centers native controls in the same compact row on Windows and macOS', () => {
  assert.equal(TITLEBAR_HEIGHT, 36)
  const caption = { height: TITLEBAR_HEIGHT, color: '#f9fafb', symbolColor: '#0f1115' }
  const windows = frameOptions('win32', 'mica', caption)
  assert.equal(windows.titleBarOverlay.height, TITLEBAR_HEIGHT)
  const mac = frameOptions('darwin', 'vibrancy', caption)
  assert.equal(mac.trafficLightPosition.y * 2 + 14, TITLEBAR_HEIGHT)
  assert.equal(CAPTION_HEIGHT, 52)
})

test('a minimized or hidden macOS window paints the fill until the vibrancy is back', () => {
  const win = Object.assign(new EventEmitter(), {
    minimized: false, visible: true, calls: [],
    isDestroyed: () => false, isMinimized() { return this.minimized }, isVisible() { return this.visible },
    setVibrancy(value) { this.calls.push(['vibrancy', value]) }, setBackgroundColor(value) { this.calls.push(['background', value]) },
  })
  keepVibrancy(win, () => '#f9fafb')
  win.minimized = true
  win.emit('minimize')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', null], ['background', '#f9fafb']])
  win.minimized = false
  win.emit('restore')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', 'sidebar'], ['background', '#00000000']])
  win.visible = false
  win.emit('hide')
  assert.deepEqual(win.calls.splice(0), [['vibrancy', null], ['background', '#f9fafb']])
})

test('only plain CSS colors reach the caption buttons', () => {
  assert.equal(cssColor('rgba(252, 252, 252, 1)'), true)
  assert.equal(cssColor('rgb(20, 20, 20)'), true)
  assert.equal(cssColor('#f9fafb'), true)
  assert.equal(cssColor('red'), false)
  assert.equal(cssColor('url(x)'), false)
  assert.equal(cssColor(7), false)
})

test('a theme id does not reach the native theme', () => {
  assert.equal(nativeThemeSource('dark'), 'dark')
  assert.equal(nativeThemeSource('system'), 'system')
  assert.equal(nativeThemeSource('moonlight'), undefined)
  assert.equal(nativeThemeSource(null), undefined)
})

test('the Settings scrim dims without backdrop blur over macOS window material (#2619)', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const rule = /html\[data-windows-titlebar\] body\[data-bt-os=macos\]\[data-bt-material=on\] \.bt-ui-dialog-mask\[data-variant="console"\]\{([^}]*)\}/u.exec(css)
  assert.ok(rule, 'the vibrancy override is scoped to the Settings console dialog mask with window material on')
  assert.match(rule[1], /(?:^|;)\s*-webkit-backdrop-filter:\s*none;/u)
  assert.match(rule[1], /(?:^|;)\s*backdrop-filter:\s*none;/u)
  assert.doesNotMatch(rule[1], /\b(?:background|opacity|animation)\b/u)
})

test('the frameless tool strip and conversation list keep a drag band above their controls', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const strip = /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) :is\(\.dsb-navigation-rail,\.bt-leftcol:not\(\[data-leaving\]\)\)::before\{([^}]*)\}/u.exec(css)
  assert.ok(strip)
  assert.match(strip[1], /(?:^|;)inset:0 0 auto;/u)
  assert.match(strip[1], /(?:^|;)height:var\(--dsb-band\);/u)
  assert.match(strip[1], /(?:^|;)-webkit-app-region:drag;/u)
  assert.match(strip[1], /(?:^|;)app-region:drag(?:;|$)/u)
  assert.match(css, /\.dsb-navigation-rail\{[^}]*padding:calc\(var\(--dsb-band\) \+ 6px\)/u)
  assert.match(css, /html\[data-windows-titlebar\] body \.bt-leftcol:not\(\[data-left=rail\]\)\{padding-top:var\(--dsb-band\)\}/u)
  assert.match(css, /\.bt-leftcol:not\(\[data-left=rail\]\) \.bt-side-top\{[^}]*-webkit-app-region:no-drag;/u)
  const rail = /\.dsb-navigation-rail\{[^}]*z-index:(\d+);/u.exec(css)
  const toggle = /html\[data-dsb-desktop\] body \.bt-title-toggle\{z-index:(\d+);-webkit-app-region:no-drag;app-region:no-drag\}/u.exec(css)
  assert.ok(rail && toggle)
  assert.ok(Number(toggle[1]) > Number(rail[1]), 'the sidebar toggle sits above the navigation rail')
})

test('modal cards, pickers and app-shell dialogs keep a top drag strip in frameless windows', () => {
  const cardCss = readFileSync(new URL('../src/page-card.css', import.meta.url), 'utf8')
  const cardStrip = /:is\(html\[data-windows-titlebar\],html\[data-frame=band\]\):not\(\[data-fullscreen\]\) \.dsb-card-layer::before\{([^}]*)\}/u.exec(cardCss)
  assert.ok(cardStrip, 'page-card.css defines a top drag strip for main and start windows')
  assert.match(cardStrip[1], /position:absolute/)
  assert.match(cardStrip[1], /inset:0 0 auto/)
  assert.match(cardStrip[1], /z-index:1/)
  assert.match(cardStrip[1], /-webkit-app-region:drag/)
  assert.match(cardStrip[1], /app-region:drag/)

  const cardBox = /\.dsb-card\{([^}]*)\}/u.exec(cardCss)
  assert.ok(cardBox)
  assert.match(cardBox[1], /position:relative/)
  assert.match(cardBox[1], /z-index:2/)
  assert.match(cardBox[1], /-webkit-app-region:no-drag/)
  assert.match(cardBox[1], /var\(--dsb-card-top,16px\)/)

  // Start page explicitly sets data-frame="band" when frameless so page-card.css matches it.
  const startJs = readFileSync(new URL('../src/start/start.js', import.meta.url), 'utf8')
  assert.match(startJs, /root\.dataset\.frame = next\.frame === 'system' \? 'system' : 'band'/u)

  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const drawerStrip = /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) \.dsb-drawer-scrim::before\{([^}]*)\}/u.exec(appCss)
  assert.ok(drawerStrip, 'app.css defines a top drag strip for the mobile drawer scrim')
  assert.match(drawerStrip[1], /z-index:1/)
  assert.match(drawerStrip[1], /-webkit-app-region:drag/)
  assert.match(drawerStrip[1], /app-region:drag/)

  // Unified Dialog masks (modals, shortcuts, presets, feedback, sign-in, lightbox) own the frameless drag strip centrally in ui/dialog.js.
  const dialogJs = readFileSync(new URL('../../ds-bot/src/client/ui/dialog.js', import.meta.url), 'utf8')
  const dialogStrip = /:where\(:is\(html\[data-windows-titlebar\],html\[data-platform=darwin\]\):not\(\[data-fullscreen\]\) \.bt-ui-dialog-mask:not\(\[data-has-scrim\]\)\)::before,:where\(:is\(html\[data-windows-titlebar\],html\[data-platform=darwin\]\):not\(\[data-fullscreen\]\) \.bt-ui-dialog-mask\[data-has-scrim\]>\[data-bt-dialog-scrim\]\)::before\{([^}]*)\}/u.exec(dialogJs)
  assert.ok(dialogStrip, 'DIALOG_CSS defines a top drag strip for all masked dialogs including lightbox and modals')
  assert.match(dialogStrip[1], /z-index:1/)
  assert.match(dialogStrip[1], /-webkit-app-region:drag/)
  assert.match(dialogStrip[1], /app-region:drag/)
  assert.match(dialogJs, /:where\(\.bt-ui-dialog\)\{[^}]*z-index:2[^}]*-webkit-app-region:no-drag;app-region:no-drag/)

  assert.match(appCss, /\.dsb-lightbox>:is\(\.dsb-lightbox-close,\.dsb-lightbox-save\)\{[^}]*z-index:3[^}]*-webkit-app-region:no-drag/)
  assert.match(appCss, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) \.dsb-lightbox>:is\(\.dsb-lightbox-close,\.dsb-lightbox-save\)\{top:calc\(var\(--bt-titlebar-h,var\(--dsb-band\)\) \+ 12px\)\}/)
})

test('side panels and panes do not double-offset Windows caption buttons horizontally below the caption band', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const stylesJs = readFileSync(new URL('../../ds-bot/src/client/styles.js', import.meta.url), 'utf8')
  // styles.js already shifts .bt-panel and .bt-pane below the Windows caption bar via padding-top.
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) :is\(\.bt-pane,\.bt-panel\)\{[^}]*padding-top:var\(--bt-caption-band\)/)
  // Therefore app.css must not also reserve horizontal titlebar button clearance on their top rows.
  assert.doesNotMatch(appCss, /--dsb-buttons-w/)
  assert.doesNotMatch(appCss, /\.bt-panel[^}]*\.bt-drawer-top\{[^}]*padding-right:/)
  assert.doesNotMatch(appCss, /\.bt-panel \.bt-ptabs\{[^}]*padding-right:/)
  assert.doesNotMatch(appCss, /\.bt-pane :is\(\.bt-to,\.bt-create-head\)\{[^}]*padding-right:/)
  // Strip-less drawer top rows breathe cleanly inside the unified 52px top band,
  // Windows keeps a hairline below the OS caption band except in the strip-less details view,
  // and macOS panels reach the window's top edge with no dead caption band.
  assert.equal(CAPTION_HEIGHT, 52)
  assert.match(stylesJs, /:is\(\.bt-drawer-top,\.bt-subhead\)\[data-window-drag\]\{padding-top:11px\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=windows\] \.bt-panel:is\(:not\(\[data-view=details\]\),:has\(>\.bt-ptabs\)\)::before\{border-bottom:\.5px solid var\(--bt-line\);box-sizing:border-box\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\{--bt-caption-band:0px;padding-top:0\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel::before\{display:none\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\[data-overlay\]>\.bt-ptabs,html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=macos\] \.bt-panel\[data-overlay\]>\.bt-panel-view>:is\(\.bt-drawer-top,\.bt-subhead\)\{padding-left:calc\(var\(--bt-caption-start,76px\) \+ 12px\)\}/)
  assert.match(stylesJs, /html\[data-windows-titlebar\] body\[data-bt-os=macos\] \.bt-panel>\[data-window-drag\],html\[data-windows-titlebar\] body\[data-bt-os=macos\] \.bt-panel>\.bt-panel-view>\[data-window-drag\]\{-webkit-app-region:drag;app-region:drag\}/)
  const startCss = readFileSync(new URL('../src/start/start.css', import.meta.url), 'utf8')
  const cardCss = readFileSync(new URL('../src/page-card.css', import.meta.url), 'utf8')
  assert.match(startCss, /\.band\{[^}]*height:52px/)
  assert.match(cardCss, /--dsb-card-top:var\(--bt-titlebar-h,52px\)/)
})

test('floating header pill keeps optical vertical balance with synced fade mask and scroll clearances', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-head\{[^}]*padding-block-start:calc\(16px \+ env\(safe-area-inset-top,0px\)\)/)
  assert.match(appCss, /\.dsb-head::before\{[^}]*height:calc\(84px \+ env\(safe-area-inset-top,0px\)\);background:linear-gradient\(to bottom,var\(--bt-main\) 0%,var\(--bt-main\) calc\(34px \+ env\(safe-area-inset-top,0px\)\),color-mix\(in srgb,var\(--bt-main\) 78%,transparent\) calc\(59px \+ env\(safe-area-inset-top,0px\)\),color-mix\(in srgb,var\(--bt-main\) 0%,transparent\) 100%\)/)
  assert.match(appCss, /\.dsb-scroll\{padding:calc\(76px \+ env\(safe-area-inset-top,0px\)\)/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(102px \+ env\(safe-area-inset-top,0px\)\)\}/)
  assert.match(appCss, /body\[data-bt-goal="2"\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(132px \+ env\(safe-area-inset-top,0px\)\)\}/)
  assert.match(appCss, /\.dsb-head-conn\{[^}]*top:calc\(16px \+ env\(safe-area-inset-top,0px\)\)/)
  assert.match(appCss, /\.dsb-mobile-menu\{[^}]*top:calc\(18px \+ env\(safe-area-inset-top,0px\)\)/)
})

test('Windows conversation headers share the native overlay clearance only while windowed', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const agentCss = readFileSync(new URL('../ui/src/agent-session-layout.css', import.meta.url), 'utf8')
  const clearance = /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=windows\] \.dsb-main\{([^}]*)\}/u.exec(css)
  assert.match(clearance?.[1] ?? '', /--dsb-caption-end:max\(0px,calc\(100vw - env\(titlebar-area-x,0px\) - env\(titlebar-area-width,100vw\) - var\(--dsb-chat-right-gap,0px\)\)\)/u)
  const rule = /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body\[data-bt-os=windows\] \.dsb-head:not\(\.dsb-head-classic\)\{([^}]*)\}/u.exec(css)
  assert.ok(rule)
  assert.match(rule[1], /padding-inline:max\(12px,var\(--dsb-history-clearance\)\) calc\(13px \+ var\(--dsb-caption-end\)\)/u)
  assert.match(rule[1], /padding-top:[^;]*env\(titlebar-area-height,var\(--dsb-band\)\)/u)
  assert.match(agentCss, /\.dsb-head-classic > \.dsb-classic-bar\s*\{[^}]*padding-inline:\s*max\(17px,var\(--dsb-history-clearance\)\) calc\(13px \+ var\(--dsb-caption-end,0px\)\)/u)
  assert.match(css, /--dsb-history-start:calc\(var\(--bt-caption-start,0px\) \+ 48px\)/u)
  assert.match(css, /\.dsb-history-buttons\{position:fixed;[^}]*inset-inline-start:var\(--dsb-history-start\)[^}]*app-region:no-drag/u)
})
