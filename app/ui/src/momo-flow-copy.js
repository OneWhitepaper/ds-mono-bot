import { language, t } from '../../../ds-bot/src/client/i18n.js'

export const FLOW_DESCRIPTION = 'AI canvas, assets and video workflows.'
const locales = ['zh', 'zh-tw', 'ja', 'ko', 'es', 'fr', 'de']
const copy = {
  [FLOW_DESCRIPTION]: [
    'AI 画布、素材和视频工作流。', 'AI 畫布、素材與影片工作流程。', 'AI キャンバス、素材、動画ワークフロー。',
    'AI 캔버스, 에셋 및 동영상 워크플로.', 'Lienzo de IA, recursos y flujos de vídeo.',
    'Canevas IA, ressources et flux vidéo.', 'KI-Leinwand, Medien und Video-Workflows.',
  ],
  'Uninstall': ['卸载', '解除安裝', 'アンインストール', '제거', 'Desinstalar', 'Désinstaller', 'Deinstallieren'],
  'Uninstall MoMo Flow?': [
    '卸载 MoMo Flow？', '解除安裝 MoMo Flow？', 'MoMo Flow をアンインストールしますか？',
    'MoMo Flow를 제거할까요?', '¿Desinstalar MoMo Flow?', 'Désinstaller MoMo Flow ?', 'MoMo Flow deinstallieren?',
  ],
  'MoMo Flow will stop. Your projects and settings will stay on this device.': [
    'MoMo Flow 将停止运行，项目和设置会保留在本机。', 'MoMo Flow 將停止執行，專案和設定會保留在本機。',
    'MoMo Flow を停止します。プロジェクトと設定はこの端末に残ります。',
    'MoMo Flow가 중지됩니다. 프로젝트와 설정은 이 기기에 보관됩니다.',
    'MoMo Flow se detendrá. Tus proyectos y ajustes se conservarán en este dispositivo.',
    'MoMo Flow va s’arrêter. Vos projets et réglages resteront sur cet appareil.',
    'MoMo Flow wird beendet. Projekte und Einstellungen bleiben auf diesem Gerät gespeichert.',
  ],
  'MoMo Flow could not start.': [
    'MoMo Flow 启动失败。', 'MoMo Flow 啟動失敗。', 'MoMo Flow を起動できませんでした。', 'MoMo Flow를 시작할 수 없습니다.',
    'No se pudo iniciar MoMo Flow.', 'Impossible de démarrer MoMo Flow.', 'MoMo Flow konnte nicht gestartet werden.',
  ],
  'MoMo Flow stopped unexpectedly.': [
    'MoMo Flow 意外停止。', 'MoMo Flow 意外停止。', 'MoMo Flow が予期せず停止しました。', 'MoMo Flow가 예기치 않게 중지되었습니다.',
    'MoMo Flow se detuvo inesperadamente.', 'MoMo Flow s’est arrêté de manière inattendue.', 'MoMo Flow wurde unerwartet beendet.',
  ],
  'Could not load the MoMo Flow canvas.': [
    'MoMo Flow 画布加载失败。', 'MoMo Flow 畫布載入失敗。', 'MoMo Flow のキャンバスを読み込めませんでした。', 'MoMo Flow 캔버스를 불러올 수 없습니다.',
    'No se pudo cargar el lienzo de MoMo Flow.', 'Impossible de charger le canevas MoMo Flow.', 'Die MoMo Flow-Leinwand konnte nicht geladen werden.',
  ],
  'Could not prepare the MoMo Flow runtime.': [
    '无法准备 MoMo Flow 运行环境。', '無法準備 MoMo Flow 執行環境。', 'MoMo Flow の実行環境を準備できませんでした。',
    'MoMo Flow 실행 환경을 준비할 수 없습니다.', 'No se pudo preparar el entorno de MoMo Flow.',
    'Impossible de préparer l’environnement MoMo Flow.', 'Die MoMo Flow-Laufzeitumgebung konnte nicht vorbereitet werden.',
  ],
  'Could not save the MoMo Flow installation status.': [
    '无法保存 MoMo Flow 安装状态。', '無法儲存 MoMo Flow 安裝狀態。', 'MoMo Flow のインストール状態を保存できませんでした。',
    'MoMo Flow 설치 상태를 저장할 수 없습니다.', 'No se pudo guardar el estado de instalación de MoMo Flow.',
    'Impossible d’enregistrer l’état d’installation de MoMo Flow.', 'Der Installationsstatus von MoMo Flow konnte nicht gespeichert werden.',
  ],
  'Could not connect to MoMo Flow.': [
    '无法连接 MoMo Flow。', '無法連線到 MoMo Flow。', 'MoMo Flow に接続できませんでした。', 'MoMo Flow에 연결할 수 없습니다.',
    'No se pudo conectar con MoMo Flow.', 'Impossible de se connecter à MoMo Flow.', 'Verbindung mit MoMo Flow fehlgeschlagen.',
  ],
}

export function flowText(key) {
  return copy[key]?.[locales.indexOf(language().toLowerCase())] ?? t(key)
}

const errors = {
  startup: 'MoMo Flow could not start.',
  stopped: 'MoMo Flow stopped unexpectedly.',
  view: 'Could not load the MoMo Flow canvas.',
  runtime: 'Could not prepare the MoMo Flow runtime.',
  install: 'Could not save the MoMo Flow installation status.',
}

export function flowError(code) {
  return flowText(errors[code] ?? 'Could not connect to MoMo Flow.')
}
