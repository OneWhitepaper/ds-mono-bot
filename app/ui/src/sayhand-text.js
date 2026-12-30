import { language, t } from '../../../ds-bot/src/client/i18n.js'

const translations = {
  'Start MoMo Go': ['启动 MoMo Go', '啟動 MoMo Go'],
  'Quit MoMo Go': ['退出 MoMo Go', '結束 MoMo Go'],
  'Open settings': ['打开设置', '開啟設定'],
  'Starting MoMo Go…': ['正在启动 MoMo Go…', '正在啟動 MoMo Go…'],
  'Quitting MoMo Go…': ['正在退出 MoMo Go…', '正在結束 MoMo Go…'],
  'Requires the Windows x64 desktop app, Windows 10 version 2004 or later and WebView2.':
    ['需要 Windows 10 2004 或更高版本、x64 桌面端和 WebView2。', '需要 Windows 10 2004 或更新版本、x64 桌面版和 WebView2。'],
  'Settings opened in a separate window.': ['设置已在独立窗口中打开。', '設定已在獨立視窗中開啟。'],
  'Quit the other copy of MoMo Go or SayHand in the Windows tray, then retry.':
    ['请先从 Windows 托盘退出其他 MoMo Go 或 SayHand 实例，再重试。', '請先從 Windows 系統匣結束其他 MoMo Go 或 SayHand，再重試。'],
  'Could not prepare MoMo Go. Check your connection and retry.': ['无法准备 MoMo Go，请检查网络后重试。', '無法準備 MoMo Go，請檢查網路後重試。'],
  'Could not open settings. Check that Microsoft Edge WebView2 is installed.':
    ['无法打开设置，请检查是否已安装 Microsoft Edge WebView2。', '無法開啟設定，請檢查是否已安裝 Microsoft Edge WebView2。'],
  'MoMo Go stopped unexpectedly.': ['MoMo Go 意外退出。', 'MoMo Go 意外結束。'],
  'Could not start MoMo Go.': ['无法启动 MoMo Go。', '無法啟動 MoMo Go。'],
  'Could not connect to MoMo Go.': ['无法连接到 MoMo Go。', '無法連線到 MoMo Go。'],
}

export function text(key) {
  const locale = language().toLowerCase()
  return translations[key]?.[locale === 'zh' ? 0 : locale === 'zh-tw' ? 1 : -1] ?? t(key)
}
