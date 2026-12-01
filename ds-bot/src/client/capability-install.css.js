export const CAPABILITY_INSTALL_CSS = `
.bt-install-stack{--cap-install-ink:var(--dsw-alias-label-primary,CanvasText);--cap-install-ink-muted:var(--dsw-alias-label-secondary,CanvasText);--cap-install-card:var(--dsw-alias-bg-layer-1,Canvas);--cap-install-border:var(--dsw-alias-border-l2,GrayText);--cap-install-badge:var(--dsw-alias-bg-layer-1,Canvas);--cap-install-badge-ink:var(--dsw-alias-label-secondary,CanvasText);--cap-install-error:var(--dsw-alias-state-error-primary,CanvasText);--cap-install-warning:var(--dsw-alias-state-warn-primary,CanvasText);--cap-install-hover:color-mix(in srgb,var(--cap-install-ink) 8%,transparent);--cap-install-active:color-mix(in srgb,var(--cap-install-ink) 15%,transparent);--cap-install-accent:var(--dsw-alias-brand-primary,Highlight);--cap-install-accent-ink:var(--dsw-alias-label-primary-inverted,HighlightText)}
:is(.bt-settings-layer,.dsb-frame) .bt-install-stack{--cap-install-ink:var(--bt-ink);--cap-install-ink-muted:var(--bt-ink-2);--cap-install-card:var(--bt-card);--cap-install-border:var(--bt-line);--cap-install-badge:var(--bt-tag-bg);--cap-install-badge-ink:var(--bt-tag-ink);--cap-install-error:var(--bt-danger);--cap-install-warning:var(--bt-warn);--cap-install-hover:var(--bt-hover);--cap-install-active:var(--bt-active);--cap-install-accent:var(--bt-accent);--cap-install-accent-ink:var(--bt-accent-ink,HighlightText)}
.bt-install-stack{display:flex;flex-direction:column;gap:8px;min-width:0;font-family:var(--bt-font,system-ui);color:var(--cap-install-ink)}
.bt-install-stack h3{margin:4px 0 0;font-size:14px;font-weight:600}
.bt-install-dock{width:100%;box-sizing:border-box;max-height:min(40vh,380px);overflow:auto;overscroll-behavior:contain;padding:2px;margin:0 auto}
.bt-install-card{flex:none;min-width:0;background:var(--cap-install-card);border:1px solid var(--cap-install-border);border-radius:12px;color:var(--cap-install-ink)}
.bt-install-body,.bt-install-details,.bt-install-fields{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-install-body{padding:12px}
.bt-install-title{display:flex;justify-content:space-between;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap;font-size:13px;overflow-wrap:anywhere}
.bt-install-title strong{font-weight:600}
.bt-install-title .bt-tag{max-width:100%;white-space:normal;overflow-wrap:anywhere;border-radius:999px;line-height:18px;font-size:11px;padding:0 6px;background:var(--cap-install-badge);color:var(--cap-install-badge-ink)}
.bt-install-title [data-install-status=failed]{color:var(--cap-install-error)}
.bt-install-title :is([data-install-status=waiting-approval],[data-install-status=waiting-credentials],[data-install-status=restart-required]){background:var(--cap-install-card);color:var(--cap-install-ink);box-shadow:inset 0 0 0 1px var(--cap-install-warning)}
.bt-install-meta,.bt-install-hint,.bt-install-source,.bt-install-tools,.bt-install-approval,.bt-install-review{font-size:12px;line-height:18px;color:var(--cap-install-ink-muted);overflow-wrap:anywhere}
.bt-install-hint{margin:0}
.bt-install-stack .bt-error,.bt-install-actions .bt-danger{color:var(--cap-install-error)}
.bt-install-source,.bt-install-approval code,.bt-install-review code{font-family:var(--bt-mono,monospace)}
.bt-install-review{display:flex;flex-direction:column;gap:4px;margin:0}
.bt-install-review dt{font-weight:600}
.bt-install-review dd{margin:0;white-space:pre-wrap}
.bt-install-tools ul,.bt-install-approval ul{padding-left:20px;margin:0}
.bt-install-selects{display:flex;flex-wrap:wrap;gap:8px}
.bt-install-field{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:13px;overflow-wrap:anywhere}
.bt-install-selects>.bt-install-field{flex:1 1 160px}
.bt-install-field>.bt-sel{width:100%}
.bt-install-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.bt-install-actions:empty{display:none}
.bt-install-stack .bt-soft{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:28px;padding:0 12px;border:0;border-radius:999px;background:var(--cap-install-hover);color:var(--cap-install-ink);font:inherit;font-size:12px;font-weight:500;cursor:pointer}
.bt-install-stack .bt-soft:hover:not(:disabled){background:var(--cap-install-active)}
.bt-install-stack .bt-install-primary,.bt-install-stack .bt-install-primary:hover:not(:disabled){background:var(--cap-install-accent);color:var(--cap-install-accent-ink)}
.bt-install-stack .bt-danger:not(:disabled){color:var(--cap-install-error)}
.bt-install-stack :is(.bt-soft,.bt-input,.bt-select):disabled{opacity:.45;cursor:default}
.bt-install-stack :is(.bt-soft,.bt-input,.bt-select):focus-visible{outline:2px solid var(--cap-install-accent);outline-offset:2px}
.bt-install-stack :is(.bt-input,.bt-select){box-sizing:border-box;width:100%;max-width:100%;height:36px;padding:0 10px;border:1px solid var(--cap-install-border);border-radius:8px;background-color:var(--cap-install-card);color:var(--cap-install-ink);font:inherit}
.bt-install-stack .bt-input-area{height:auto;min-height:80px;padding:8px 10px;font-family:var(--bt-mono,monospace);resize:vertical}
body[data-ds-dark-theme] .bt-install-dock .bt-select{color-scheme:dark}
`
