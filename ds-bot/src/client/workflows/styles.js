export const WORKFLOW_CSS = `
.bt-workflow-library{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-workflow-card{display:flex;flex-direction:column;gap:12px;padding:16px;min-width:0;overflow-wrap:anywhere}
.bt-workflow-card h3,.bt-workflow-run h3{margin:0;font-size:13px;font-weight:600;line-height:18px}
.bt-workflow-card p,.bt-workflow-steps p{margin:0}
.bt-workflow-turn{margin:8px 0;min-width:0}
.bt-tool.bt-workflow-trigger{box-sizing:border-box;width:auto;height:auto;min-width:28px;min-height:28px;padding:4px 8px;flex:none;white-space:nowrap;font:500 12px/18px var(--bt-font)}
.bt-workflow-turn .bt-workflow-card{background:var(--bt-card);border:1px solid var(--bt-line);border-radius:12px}
.bt-workflow-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.bt-workflow-actions>.bt-input{flex:1 1 160px;min-width:0}
.bt-workflow-row{width:100%;text-align:start;font:inherit;cursor:pointer;border:0;background:transparent;color:var(--bt-ink)}
.bt-workflow-row[aria-expanded=true]{background:var(--bt-hover)}
.bt-workflow-editor,.bt-workflow-response{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-workflow-editor label,.bt-workflow-response>label{display:flex;flex-direction:column;gap:6px;min-width:0;font-size:12px;color:var(--bt-ink-2)}
.bt-workflow-editor .bt-input,.bt-workflow-response .bt-input{box-sizing:border-box;width:100%;min-width:0}
.bt-workflow-editor fieldset{display:flex;flex-direction:column;gap:8px;padding:12px;margin:0;border:1px solid var(--bt-line);border-radius:12px;min-width:0}
.bt-workflow-editor legend{padding:0 4px;font-size:12px;color:var(--bt-ink-2)}
.bt-workflow-input-row{display:flex;flex-wrap:wrap;gap:8px}
.bt-workflow-input-row>label{flex:1 1 160px;min-width:0}
.bt-workflow-editor .bt-workflow-check,.bt-workflow-check{display:flex;flex-direction:row;align-items:center;gap:8px;min-height:28px;font-size:12px;color:var(--bt-ink-2)}
.bt-workflow-check input{accent-color:var(--bt-accent);width:16px;height:16px;margin:6px}
.bt-workflow-steps{display:flex;flex-direction:column;gap:8px;padding-left:24px;margin:0;min-width:0;font-size:13px;line-height:18px}
.bt-workflow-steps>li{padding:8px 0;min-width:0}
.bt-workflow-steps>.bt-workflow-branch-step{padding-inline-start:12px}
.bt-workflow-step-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;min-width:0}
.bt-workflow-step-head>span:first-child{min-width:0;overflow-wrap:anywhere}
.bt-workflow-step-head>.bt-workflow-step-toggle+span{flex:1;min-width:0;overflow-wrap:anywhere}
.bt-workflow-step-head>.bt-tag{box-sizing:border-box;max-width:100%;white-space:normal}
.bt-workflow-edit-step{justify-content:flex-start}
.bt-workflow-edit-step>.bt-input{flex:1 1 120px;width:auto}
.bt-workflow-step-toggle{accent-color:var(--bt-accent);width:16px;height:16px;margin:0}
.bt-workflow-steps [data-workflow-state=skipped],.bt-workflow-steps [data-workflow-state=not_taken]{color:var(--bt-ink-3)}
.bt-workflow-steps [data-workflow-state=failed]{color:var(--bt-danger)}
.bt-workflow-json,.bt-workflow-output{font-family:var(--bt-mono);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-workflow-json{min-height:240px;resize:vertical}
.bt-workflow-output{max-height:280px;overflow:auto}
.bt-workflow-run{display:flex;flex-direction:column;gap:12px;padding-top:12px;border-top:1px solid var(--bt-line)}
.bt-workflow-history{padding-top:12px;border-top:1px solid var(--bt-line)}
.bt-workflow-history ul{list-style:none;margin:8px 0 0;padding:0}
.bt-workflow-history li{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-height:36px;font-size:12px}
.bt-workflow-history time{color:var(--bt-ink-3)}
.bt-card-dock>.bt-workflow-activity{width:100%}
.bt-workflow-activity,.bt-workflow-learning{display:flex;flex-direction:column;gap:8px;min-width:0;margin:8px 0}
.bt-workflow-chat-card{padding:12px;min-width:0;overflow-wrap:anywhere}
.bt-workflow-chat-card>summary,.bt-workflow-draft-detail>summary{cursor:pointer;font-size:12px;line-height:18px;color:var(--bt-ink-2);min-height:28px}
.bt-workflow-draft-detail{font-size:12px;color:var(--bt-ink-2);min-width:0}
.bt-workflow-draft-detail>div{display:flex;flex-direction:column;gap:6px;margin:8px 0;min-width:0}
.bt-workflow-draft-detail pre{margin:8px 0}
`
