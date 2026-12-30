import { WORKFLOW_CAPTURE_THEME_CSS } from '../themes.js'

const CAPTURE_BUTTON_TRANSITION = 'width .2s ease,border-color .18s ease,background-color .18s ease,box-shadow .18s ease,transform .15s ease'

export const WORKFLOW_CSS = `
${WORKFLOW_CAPTURE_THEME_CSS}
.bt-workflow-library{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-workflow-card{display:flex;flex-direction:column;gap:12px;padding:16px;min-width:0;overflow-wrap:anywhere}
.bt-workflow-card h3,.bt-workflow-run h3{margin:0;font-size:13px;font-weight:600;line-height:18px}
.bt-workflow-card p,.bt-workflow-steps p{margin:0}
.bt-workflow-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.bt-workflow-actions>.bt-input{flex:1 1 160px;min-width:0}
.bt-workflow-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));gap:12px;margin:0;padding:0;list-style:none}
.bt-q.bt-workflow-tile{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:start;gap:10px;width:100%;min-width:0;max-width:none;margin:0;padding:12px;border-radius:16px;background:var(--bt-hover)}
.bt-q.bt-workflow-tile[data-selected]{box-shadow:inset 0 0 0 1px var(--bt-line-2)}
.bt-workflow-tile-icons{display:flex;flex-direction:column;gap:4px;color:var(--bt-ink-2)}
.bt-workflow-tile-icons>span{display:grid;place-items:center;width:32px;height:25px;border-radius:8px;background:var(--bt-card);box-shadow:0 1px 3px var(--bt-line)}
.bt-workflow-tile-icons svg,.bt-workflow-tile-run svg{width:15px;height:15px;flex:none}
.bt-workflow-tile-main{display:flex;flex-direction:column;align-items:flex-start;gap:8px;min-width:0}
.bt-workflow-tile-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;max-width:100%;margin:0;padding:0;border:0;border-radius:4px;background:none;color:var(--bt-ink);text-align:start;font:inherit;font-size:14px;font-weight:600;line-height:1.4;cursor:pointer}
.bt-workflow-tile-title:hover{text-decoration:underline;text-underline-offset:3px}
.bt-workflow-tile-title:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-workflow-tile-meta{margin:0;color:var(--bt-ink-2);font-size:12px;line-height:1.4}
.bt-workflow-tile-run{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--bt-line-2)}
.bt-round.bt-workflow-tile-more{width:28px;height:28px}
.bt-workflow-tile-more svg{width:16px;height:16px}
.bt-menu.bt-workflow-tile-menu{z-index:85}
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

.bt-workflow-capture{--capture-notice-radius:11px;position:relative;align-self:stretch;z-index:5;width:100%;min-width:0;font:13px/normal var(--bt-font);color:var(--bt-capture-ink)}
.bt-workflow-capture-row,.bt-workflow-capture-saved{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.bt-workflow-capture-saved{gap:6px;min-height:27px;margin-block-end:5px;padding-inline:4px;color:var(--bt-capture-muted);font-size:11px}
.bt-workflow-capture-saved>span{display:flex;align-items:center;gap:6px;min-width:0}
.bt-workflow-capture-saved>span>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-workflow-capture-saved svg{width:14px;height:14px;flex:none;color:var(--bt-capture-green)}
.bt-workflow-capture-saved .bt-soft{padding:6px 2px 6px 8px;border:0;background:transparent;box-shadow:none;color:var(--bt-capture-accent-hover);font:inherit;font-weight:600}
.bt-workflow-capture-saved .bt-soft:hover:not(:disabled){text-decoration:underline}
.bt-workflow-capture .bt-workflow-capture-notice.bt-q{position:fixed;inset-inline-end:28px;inset-block-end:153px;z-index:8;display:flex;flex-direction:row;align-items:center;gap:9px;box-sizing:border-box;width:max-content;max-width:min(370px,calc(100vw - 32px));margin:0;padding:11px 14px;border:1px solid var(--bt-capture-line);border-radius:var(--capture-notice-radius);color:var(--bt-capture-ink);background:var(--bt-capture-card);box-shadow:var(--bt-capture-shadow);font-size:12px;opacity:0;transform:translateY(7px);pointer-events:none;animation:none;transition:opacity .17s ease,transform var(--bt-spring-tap, .17s ease)}
.bt-workflow-capture .bt-workflow-capture-notice[data-visible=true]{opacity:1;transform:translateY(0)}
.bt-workflow-capture-notice>span[aria-hidden=true]{color:var(--bt-capture-green);font-size:15px}
.bt-workflow-capture-pop{position:absolute;inset-block-end:100%;inset-inline-end:0;width:min(500px,100%);display:grid;grid-template-rows:0fr;margin-bottom:0;opacity:0;transform:translateY(8px) scale(.985);transform-origin:bottom right;pointer-events:none;transition:grid-template-rows .26s ease-out,opacity .18s ease-out,transform .26s ease-out,margin-bottom .26s ease-out}
.bt-workflow-capture-pop[data-open=true]{grid-template-rows:1fr;margin-bottom:11px;opacity:1;transform:translateY(0) scale(1);pointer-events:auto}
.bt-workflow-capture .bt-workflow-capture-card.bt-q{display:flex;flex-direction:column;box-sizing:border-box;width:100%;min-height:0;max-width:none;max-height:min(520px,calc(100dvh - 190px));gap:0;margin:0;padding:0;border:1px solid var(--bt-capture-line);border-radius:var(--capture-panel-radius);background:var(--bt-capture-panel);color:var(--bt-capture-ink);box-shadow:var(--bt-capture-shadow);overflow:hidden;animation:none}
.bt-workflow-capture-card{--capture-panel-radius:14px;--capture-step-radius:9px;--capture-detail-radius:7px}
.bt-workflow-capture-header{flex:none}
.bt-workflow-capture-handle{display:flex;justify-content:center;gap:4px;flex:none;height:15px;padding-top:6px;box-sizing:border-box}
.bt-workflow-capture-handle span{width:4px;height:4px;border-radius:50%;background:var(--bt-capture-handle)}
.bt-workflow-capture-card .bt-q-head{display:grid;grid-template-columns:minmax(0,1fr) 32px;align-items:start;gap:10px;padding:8px 15px 12px;border-bottom:1px solid var(--bt-capture-line)}
.bt-workflow-capture-card .bt-q-title{overflow:hidden;font-size:13px;font-weight:600;line-height:1.45;text-overflow:ellipsis;white-space:nowrap}
.bt-workflow-capture-card .bt-q-detail{margin-block-start:3px;color:var(--bt-capture-muted);font-size:11px;line-height:normal}
.bt-workflow-capture-card .bt-q-x{width:30px;height:30px;margin-block-start:-4px;border-radius:8px;color:var(--bt-capture-muted)}
.bt-workflow-capture-card .bt-q-x:hover{background:var(--bt-capture-hover)}
.bt-workflow-capture-card .bt-q-x svg{width:16px;height:16px}
.bt-workflow-capture-message{margin:0;padding:10px 14px}
.bt-workflow-capture-message p{margin:0 0 4px}
.bt-workflow-capture :is(.bt-workflow-capture-pill.bt-pill,.bt-workflow-capture-add.bt-q-submit){box-sizing:border-box;display:flex;flex:none;align-items:center;justify-content:center;gap:9px;height:43px;min-height:43px;padding:0 14px;border:1px solid var(--bt-capture-line);border-radius:var(--capture-pill-radius,24px);background:var(--bt-capture-card);box-shadow:var(--bt-capture-button-shadow);font:inherit;white-space:nowrap;cursor:pointer;transition:${CAPTURE_BUTTON_TRANSITION}}
.bt-workflow-capture .bt-workflow-capture-pill.bt-pill{width:var(--capture-pill-width,max-content);max-width:100%;color:var(--bt-capture-ink);font-weight:600;backdrop-filter:none;-webkit-backdrop-filter:none}
.bt-workflow-capture-pill-content{display:flex;align-items:center;gap:9px;width:max-content;white-space:nowrap}
.bt-workflow-capture .bt-workflow-capture-pill.bt-pill[aria-expanded=true]{border-color:color-mix(in srgb,var(--bt-capture-accent) 34%,var(--bt-capture-line))}
.bt-workflow-capture-pill svg{width:17px;height:17px;flex:none;color:var(--bt-capture-muted)}
.bt-workflow-capture-pill[data-saved] .bt-workflow-capture-check{color:var(--bt-capture-green)}
.bt-workflow-capture .bt-workflow-capture-pill.bt-pill:hover:not(:disabled){background:var(--bt-capture-hover)}
.bt-workflow-capture :is(.bt-workflow-capture-pill.bt-pill,.bt-workflow-capture-add.bt-q-submit):hover:not(:disabled){box-shadow:var(--bt-capture-button-hover-shadow);transform:translateY(-1px)}
.bt-workflow-capture :is(.bt-workflow-capture-pill.bt-pill,.bt-workflow-capture-add.bt-q-submit):active:not(:disabled){transform:scale(.98)}
.bt-workflow-capture :is(.bt-workflow-capture-pill.bt-pill,.bt-workflow-capture-add.bt-q-submit):disabled{opacity:.45;cursor:not-allowed}
.bt-workflow-capture .bt-workflow-capture-add.bt-q-submit{min-width:76px;border-color:var(--bt-capture-accent);background:var(--bt-capture-accent);color:var(--bt-capture-accent-ink);font-size:12px;font-weight:600;animation:none}
.bt-workflow-capture .bt-workflow-capture-add.bt-q-submit:hover:not(:disabled){border-color:var(--bt-capture-accent-hover);background:var(--bt-capture-accent-hover);opacity:1}
.bt-workflow-capture :is(.bt-workflow-capture-pill,.bt-q-submit,.bt-q-x):focus-visible{outline:2px solid var(--bt-capture-accent);outline-offset:2px}
.bt-workflow-capture .bt-workflow-capture-editor{display:grid;grid-template-rows:minmax(0,1fr) auto;gap:0;min-height:0;overflow:hidden}
.bt-workflow-capture-editor .bt-workflow-capture-scroll{min-height:0;overflow:auto;overscroll-behavior:contain;padding:10px;scrollbar-color:var(--bt-capture-scrollbar) transparent;scrollbar-width:thin}
.bt-workflow-capture-editor fieldset{border:0;padding:0}
.bt-workflow-capture-editor .bt-workflow-capture-steps{display:grid;grid-auto-rows:max-content;align-content:start;list-style:none;padding:0;gap:5px}
.bt-workflow-capture-steps>li{padding:0;overflow:hidden;border:1px solid transparent;border-radius:var(--capture-step-radius);background:var(--bt-capture-step);transition:opacity .14s ease,background .14s ease,border-color .14s ease}
.bt-workflow-capture-steps>li[data-included=false]{opacity:.52;background:transparent}
.bt-workflow-capture-steps .bt-workflow-step-head{box-sizing:border-box;display:grid;grid-template-columns:17px 18px minmax(0,1fr) 28px;gap:9px;min-height:42px;padding:4px 7px}
.bt-workflow-capture-steps .bt-workflow-step-check-hitbox{box-sizing:border-box;display:grid;align-items:center;justify-items:start;width:28px;height:28px;margin-inline-start:-5px;padding-inline-start:5px;cursor:pointer}
.bt-workflow-capture-steps input.bt-workflow-step-toggle{width:16px;height:16px;accent-color:var(--bt-capture-accent);cursor:inherit}
.bt-workflow-capture-steps .bt-workflow-step-check-hitbox:has(input:disabled){cursor:default}
.bt-workflow-capture-steps .bt-workflow-step-number{display:grid;place-items:center;width:19px;height:19px;border-radius:6px;background:var(--bt-capture-number);color:var(--bt-capture-muted);font-size:10px;font-variant-numeric:tabular-nums}
.bt-workflow-step-caption{display:grid;justify-items:start;gap:1px;min-width:0;line-height:1.45}
.bt-workflow-step-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%;font-size:11px;font-weight:400;line-height:1.45}
.bt-workflow-step-kind{max-width:100%;color:var(--bt-capture-faint);font-size:9px;line-height:inherit}
.bt-workflow-step-kind[data-manual]{color:var(--bt-warn)}
.bt-workflow-step-reveal{display:grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--capture-detail-radius);background:transparent;color:var(--bt-capture-muted);cursor:pointer}
.bt-workflow-step-reveal:hover{background:var(--bt-capture-detail-hover);color:var(--bt-capture-ink)}
.bt-workflow-step-reveal:focus-visible{outline:2px solid var(--bt-capture-accent);outline-offset:-2px}
.bt-workflow-step-reveal svg{width:15px;height:15px;transition:transform var(--bt-spring-tap, .18s ease)}
.bt-workflow-step-reveal[aria-expanded=true] svg{transform:rotate(90deg)}
.bt-workflow-step-detail{display:grid;grid-template-rows:0fr;opacity:0;color:var(--bt-capture-muted);font-size:10px;line-height:1.55;overflow-wrap:anywhere;transition:grid-template-rows .2s ease,opacity .16s ease}
.bt-workflow-step-detail[data-open]{grid-template-rows:1fr;opacity:1}
.bt-workflow-step-detail-clip{min-height:0;max-height:96px;overflow:auto;scrollbar-width:thin}
.bt-workflow-step-detail-content{padding:0 12px 10px 59px}
.bt-workflow-step-detail-content :is(.bt-set-hint,.bt-workflow-draft-detail,.bt-workflow-output){font:inherit;color:inherit}
.bt-workflow-step-detail-content .bt-workflow-output{margin:0}
.bt-workflow-capture-options{margin-block-start:4px;color:var(--bt-capture-muted);font-size:12px}
.bt-workflow-capture-options>summary{min-height:28px;line-height:28px;cursor:pointer}
.bt-workflow-capture-options[open]>:not(summary){margin-block-end:8px}
.bt-workflow-capture-editor .bt-workflow-capture-footer{box-sizing:border-box;justify-content:space-between;flex-wrap:nowrap;gap:12px;min-height:56px;padding:10px 12px 10px 15px;border-top:1px solid var(--bt-capture-line);background:var(--bt-capture-footer)}
.bt-workflow-capture-footer .bt-set-hint{min-width:0;margin:0;color:var(--bt-capture-faint);font-size:10px;line-height:1.45}
.bt-workflow-capture-footer .bt-q-submit{height:32px;padding:0 12px;border:1px solid var(--bt-capture-accent);border-radius:8px;background:var(--bt-capture-accent);color:var(--bt-capture-accent-ink);font:inherit;font-size:11px;font-weight:600;white-space:nowrap;animation:none}
.bt-workflow-capture-footer .bt-q-submit:hover:not(:disabled){border-color:var(--bt-capture-accent-hover);background:var(--bt-capture-accent-hover);opacity:1}
.bt-workflow-capture-footer .bt-q-submit:disabled{opacity:.45;cursor:not-allowed}
.bt-workflow-capture-scroll>.bt-error{margin:6px 0 0}
@media(max-width:760px){.bt-workflow-capture .bt-workflow-capture-card.bt-q{max-height:min(520px,calc(100dvh - 175px))}.bt-workflow-capture-card .bt-q-head{padding:13px 12px 10px}.bt-workflow-capture-editor .bt-workflow-capture-scroll{padding:8px}.bt-workflow-capture-steps .bt-workflow-step-head{grid-template-columns:16px 18px minmax(0,1fr) 27px;gap:6px;padding-inline:5px}.bt-workflow-step-label{font-size:10px}.bt-workflow-step-detail-content{padding-inline-start:48px}}
@media(max-width:760px){.bt-workflow-capture-saved{min-height:42px}.bt-workflow-capture .bt-workflow-capture-notice.bt-q{inset-inline-end:10px;inset-block-end:140px}}
@media(prefers-reduced-motion:reduce){
  .bt-workflow-capture-pop,.bt-workflow-capture :is(.bt-workflow-capture-pill.bt-pill,.bt-workflow-capture-add.bt-q-submit,.bt-workflow-capture-notice.bt-q),.bt-workflow-step-reveal svg,.bt-workflow-step-detail,.bt-workflow-capture-steps>li{transition:none}
}
`
