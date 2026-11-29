export const CAPABILITY_CENTER_CSS = `
.bt-cap-center{display:flex;flex-direction:column;gap:16px;min-width:0}
.bt-cap-toolbar,.bt-cap-actions,.bt-cap-tabs{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-cap-toolbar>.bt-input{flex:1;min-width:180px}
.bt-cap-context{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-cap-context>.bt-sel{width:100%}
.bt-cap-tabs{gap:4px}
.bt-cap-tabs button[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-cap-list{overflow:hidden}
.bt-cap-row{display:flex;flex-direction:column;gap:6px;text-align:left;width:100%;padding:12px;border:0;background:transparent;color:var(--bt-ink);font:inherit;cursor:pointer;min-height:44px}
.bt-cap-row+.bt-cap-row{border-top:1px solid var(--bt-line)}
.bt-cap-row:hover{background:var(--bt-hover)}
.bt-cap-row[aria-expanded=true]{background:var(--bt-active)}
.bt-cap-row:focus-visible,.bt-cap-center button:focus-visible,.bt-cap-center input:focus-visible,.bt-cap-center textarea:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-cap-row-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-cap-name{font-size:13px;font-weight:500;overflow-wrap:anywhere}
.bt-cap-meta{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12px;color:var(--bt-ink-2)}
.bt-cap-reason{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-cap-notice{padding:12px;border:1px solid var(--bt-line);border-radius:12px;color:var(--bt-ink-2);font-size:12px;line-height:18px}
.bt-cap-notice[data-warning]{color:var(--bt-warn)}
.bt-cap-detail{display:flex;flex-direction:column;gap:12px;padding:16px;min-width:0}
.bt-cap-detail h3{margin:0;font-size:15px;font-weight:600}
.bt-cap-code{white-space:pre-wrap;overflow-wrap:anywhere;max-height:320px;overflow:auto;font:12px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--bt-card);border:1px solid var(--bt-line);border-radius:8px;padding:12px;margin:0}
.bt-cap-path{font:12px/18px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere;color:var(--bt-ink-2)}
.bt-cap-native-form{display:flex;flex-direction:column;gap:12px;padding:16px}
.bt-cap-native-form label{display:flex;flex-direction:column;gap:6px;font-size:13px}
.bt-cap-native-form .bt-input-area{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;min-height:180px}
.bt-cap-native-form .bt-cap-approval{flex-direction:row;align-items:center;gap:8px}
.bt-cap-tools{display:flex;flex-direction:column;gap:8px;margin:0;padding-left:20px;font-size:13px}
.bt-cap-file{display:none}
@media(max-width:640px){.bt-cap-row-head{align-items:flex-start}.bt-cap-toolbar>.bt-input{min-width:100%}.bt-cap-detail{padding:12px}}
`
