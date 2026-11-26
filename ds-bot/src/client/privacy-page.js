// Collection is disabled by the MoMo bot distribution, including inherited opt-ins.
import { createElement as h } from 'react'
import { MOMO_REPO_URL } from '../shared/brand.js'
import { t } from './i18n.js'
import { SPRING_SHAPE } from './motion.js'

const linkProps = href => ({ className: 'bt-soft bt-soft-sm bt-about-link', href, target: '_blank', rel: 'noopener noreferrer' })

export function PrivacyPage({ Section, Row }) {
  return [
    h('div', { key: 'policy', className: 'bt-note bt-priv-banner', role: 'status' }, t('Telemetry is disabled in MoMo bot.')),
    h(Section, { key: 'privacy', title: t('Privacy') },
      h(Row, { label: t('Anonymous usage statistics'), hint: t('Off') }),
      h(Row, { label: t('Anonymous error reports'), hint: t('Off') }),
      h(Row, { label: t('Upload Session Log to DeepSeek API'), hint: t('Off') }),
      h(Row, { label: t('Send feedback sessions to DeepSeek'), hint: t('Off') }),
      h(Row, { label: t('Models'), hint: t('Model providers and connectors still receive the requests you choose to send.') }),
      h(Row, { label: t('Privacy policy') }, h('a', linkProps(`${MOMO_REPO_URL}/blob/main/PRIVACY.md`), t('Open')))),
  ]
}

// Older host snapshots can still ask to mount this component during an upgrade.
export function TelemetryNotice() { return null }

export const PRIVACY_CSS = `
.bt-priv-banner{margin:0 4px 12px;color:var(--bt-warn)}
.bt-priv-layer{position:fixed;inset:0;z-index:65;display:flex;align-items:center;justify-content:center;padding:16px}
.bt-priv-layer[data-leaving] .bt-scrim{opacity:0;transition:opacity .16s ease-out}
.bt-priv-layer[data-leaving] .bt-priv-dialog{animation:bt-dialog-sink .16s ease-in forwards}
.bt-priv-dialog{position:relative;z-index:1;width:min(460px,100%);background:var(--bt-main);color:var(--bt-ink);border:.5px solid var(--bt-line-2);border-radius:16px;box-shadow:0 24px 80px rgba(0,0,0,.24);padding:20px;display:flex;flex-direction:column;gap:14px;animation:bt-dialog-rise ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
.bt-priv-head{display:flex;align-items:flex-start;gap:12px}
.bt-priv-icon{flex:none;width:36px;height:36px;border-radius:10px;background:var(--bt-hover);color:var(--bt-accent);display:inline-flex;align-items:center;justify-content:center}
.bt-priv-head-copy{min-width:0;display:flex;flex-direction:column;gap:4px}
.bt-priv-title{margin:0;font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.bt-priv-sub{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-priv-card{overflow:hidden}
.bt-priv-row{cursor:default}
.bt-priv-row:hover{background:none}
.bt-priv-foot-note{margin:0 2px;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-priv-link{color:var(--bt-accent);text-decoration:none}
.bt-priv-link:hover{text-decoration:underline}
.bt-priv-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}
.bt-priv-confirm{height:36px;padding:0 18px}
`
