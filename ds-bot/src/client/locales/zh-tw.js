import { localeCopy } from './copy.js'
import { toTraditional } from './traditional-chinese.js'

export { toTraditional }
export const COPY = localeCopy('zh-TW')

const DICT_OVERRIDES = {
  'No MCP servers found in supported apps.': '未在支援的應用程式中找到 MCP 伺服器。',
  'Tool loading': '工具載入',
  'On demand': '按需載入',
  'The model endpoint or model was not found (404). Check the base URL and model ID in model settings.': '找不到模型服務端點或模型（404）。請在模型設定中檢查基底網址與模型識別碼。',
  'Read aloud': '朗讀',
  'Stop reading': '停止朗讀',
  'Use the speaker beside a finished reply in Bot or Agent mode. Voice chat uses the same selection.': '在 Bot 或 Agent 模式下，點選已完成回覆旁的揚聲器即可朗讀。語音對話共用此設定。',
  "Document preview": "文件預覽",
  "Return to panel": "返回面板",
  "Expand preview": "展開預覽",
  "Present": "簡報放映",
  "Exit fullscreen": "退出全螢幕",
  "Fullscreen": "全螢幕",
  "PDF compatibility preview. Use the PDF viewer to select and copy text.": "目前使用 PDF 相容預覽，可在 PDF 檢視器中選取和複製文字。",
  "Fullscreen is unavailable. The expanded preview remains available.": "暫時無法全螢幕，仍可使用展開預覽。",
  "Click or Shift-click cells to select a range": "點選儲存格，按住 Shift 點選可選取範圍",
  "Copy selection": "複製選取範圍",
  "Spreadsheet selection": "試算表選取範圍",
  // "撤销" means Undo (復原) in edit history, but Revoke (撤銷) for permissions.
  Revoke: '撤銷',
  'Preview after': '預覽門檻',
  "View quota": "查看額度",
  "Hide quota": "收合額度",
  "Checking quota…": "正在查詢額度…",
  "Quota is unavailable.": "額度暫時無法使用。",
  "Quota is not supported.": "不支援查詢額度。",
  "Last checked: {time}": "上次查詢：{time}",
  "Refresh quota": "重新整理額度",
  "Could not check quota.": "無法查詢額度。",
  "No quota data reported.": "未回傳額度資料。",
  "Unnamed model": "未命名模型",
  "Weekly quota": "每週額度",
  "5-hour quota": "5 小時額度",
  "Quota disabled": "額度已停用",
  "Remaining quota unknown": "剩餘額度未知",
  "Quota exhausted": "額度已用盡",
  "{percent} remaining": "剩餘 {percent}",
  "Resets: {time}": "重設時間：{time}",
}

export function convertDict(dict) {
  const out = {}
  for (const [k, v] of Object.entries(dict)) out[k] = DICT_OVERRIDES[k] ?? toTraditional(v)
  return out
}

export function convertHostErrors(pairs) {
  return pairs.map(([re, replacement]) => [re, toTraditional(replacement)])
}
