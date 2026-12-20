import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { toTraditional } from '../../../ds-bot/src/client/locales/traditional-chinese.js'

const zh = {
  'Workflow agent': '工作流智能体',
  'Close workflow agent': '关闭工作流智能体',
  'New workflow chat': '新建工作流对话',
  'Current workflow': '当前工作流',
  'Read current workflow again': '重新读取当前工作流',
  'Reading the canvas…': '正在读取画布…',
  'Workflow unavailable': '当前工作流不可用',
  'Open a workflow in ComfyUI and try again.': '请在 ComfyUI 打开一个工作流后重试。',
  'Ask about this workflow or describe the parameters you want to change.': '可以询问这个工作流，也可以描述你想修改的参数。',
  'Ask about or edit the workflow…': '询问或修改工作流…',
  'Message to the workflow agent': '发给工作流智能体的消息',
  'Send message': '发送消息',
  'Stop response': '停止回复',
  'Thinking…': '正在思考…',
  'Response stopped.': '已停止回复。',
  'MoMo Agent': 'MoMo Agent',
  'Workflow assistant': '对话智能体',
  'Use {name} model': '使用「{name}」的模型',
  'Proposed changes': '建议修改',
  'Select changes to apply to {name}.': '选择要应用到「{name}」的修改。',
  'Apply changes': '应用修改',
  'Applying…': '正在应用…',
  'Keep discussing': '继续讨论',
  'Node {id}': '节点 {id}',
  'No value': '空值',
  'On': '开启',
  'Off': '关闭',
  'Changes applied. Save in ComfyUI to keep them.': '修改已应用。请在 ComfyUI 保存工作流。',
  'The canvas changed. Ask for an updated proposal.': '画布已变化，请重新让智能体提出修改。',
  'Could not apply these changes.': '未能应用这些修改。',
  'Could not get a response. Try again.': '暂未收到回复，请重试。',
  'Choose an available MoMo model for the workflow agent.': '请为工作流智能体选择一个可用的 MoMo 模型。',
  'This Bot is no longer available for the workflow agent.': '此 Bot 当前无法用于工作流对话。',
  'The workflow agent could not complete the request. Try again.': '工作流智能体暂时无法完成请求，请重试。',
  'The workflow model did not respond in time. Try again.': '模型响应超时，请重试。',
  'The workflow model stopped before finishing its reply. Try a shorter request.': '模型回复提前结束，请缩短请求后重试。',
  'The workflow model is rate limited. Wait a moment or choose another model.': '模型请求过于频繁，请稍后重试或切换模型。',
  'The workflow model has insufficient balance or quota. Check the account or choose another model.': '模型余额或额度不足，请检查账户或切换模型。',
  'The workflow model could not authenticate. Check its connection in Settings or choose another model.': '模型身份验证失败，请在设置中检查模型连接或切换模型。',
  'The workflow model is unavailable. Check its configuration in Settings or choose another model.': '当前模型不可用，请在设置中检查模型配置或切换模型。',
  'The workflow model rejected the request. Try a shorter request or choose another model.': '模型拒绝了请求，请缩短请求后重试或切换模型。',
  'The workflow agent returned an invalid edit. Try a more specific request.': '智能体返回的修改无法应用，请描述得更具体一些。',
  'The workflow agent is still answering.': '工作流智能体仍在回复。',
  'The workflow canvas context is unavailable.': '无法读取当前工作流画布。',
  'Enter a request for the workflow agent.': '请输入你要让工作流智能体做什么。',
  'Turn off ComfyUI automatic running before applying canvas changes.': '请关闭 ComfyUI 的自动运行，再应用画布修改。',
  'This editor could not safely apply parameter changes.': '当前编辑器无法应用这些参数修改。',
  'This MoMo workspace is currently read-only.': '当前 MoMo 工作区处于只读状态。',
}

export function comfyAgentText(key, params) {
  const locale = language()
  if ((locale !== 'zh' && locale !== 'zh-TW') || !Object.hasOwn(zh, key)) return t(key, params)
  const template = locale === 'zh-TW' ? toTraditional(zh[key]) : zh[key]
  return template.replace(/\{(\w+)\}/g, (match, name) => params?.[name] ?? match)
}
