import { createElement as h } from 'react'
import { language, t } from '../../../ds-bot/src/client/i18n.js'

const locales = ['zh', 'zh-tw', 'ja', 'ko', 'es', 'fr', 'de']
const labels = {
  'Downloads and components': ['下载与组件', '下載與元件', 'ダウンロードとコンポーネント', '다운로드 및 구성 요소', 'Descargas y componentes', 'Téléchargements et composants', 'Downloads und Komponenten'],
  Preparing: ['正在准备', '正在準備', '準備中', '준비 중', 'Preparando', 'Préparation', 'Vorbereitung'],
  Verifying: ['正在校验', '正在驗證', '検証中', '확인 중', 'Verificando', 'Vérification', 'Prüfung'],
  Installing: ['正在安装', '正在安裝', 'インストール中', '설치 중', 'Instalando', 'Installation', 'Installation'],
  Retrying: ['正在重试', '正在重試', '再試行中', '재시도 중', 'Reintentando', 'Nouvel essai', 'Neuer Versuch'],
  Downloading: ['正在下载', '正在下載', 'ダウンロード中', '다운로드 중', 'Descargando', 'Téléchargement', 'Download'],
  Paused: ['已暂停', '已暫停', '一時停止中', '일시 중지됨', 'En pausa', 'En pause', 'Pausiert'],
  Pause: ['暂停', '暫停', '一時停止', '일시 중지', 'Pausar', 'Pause', 'Pausieren'],
  Resume: ['继续下载', '繼續下載', '再開', '다시 시작', 'Reanudar', 'Reprendre', 'Fortsetzen'],
  Repair: ['修复', '修復', '修復', '복구', 'Reparar', 'Réparer', 'Reparieren'],
  Update: ['更新', '更新', '更新', '업데이트', 'Actualizar', 'Mettre à jour', 'Aktualisieren'],
  Installed: ['已安装', '已安裝', 'インストール済み', '설치됨', 'Instalado', 'Installé', 'Installiert'],
  Latest: ['最新版本', '最新版本', '最新', '최신', 'Última versión', 'Dernière version', 'Neueste Version'],
  'On disk': ['占用空间', '佔用空間', 'ディスク使用量', '디스크 사용량', 'En disco', 'Sur disque', 'Auf dem Datenträger'],
  'Unsupported platform': ['当前平台暂不支持', '目前平台暫不支援', '非対応の環境です', '지원하지 않는 플랫폼', 'Plataforma no compatible', 'Plateforme incompatible', 'Plattform nicht unterstützt'],
  'Uninstall component?': ['卸载组件？', '解除安裝元件？', 'アンインストールしますか？', '구성 요소를 제거할까요?', '¿Desinstalar componente?', 'Désinstaller le composant ?', 'Komponente deinstallieren?'],
  'Projects and settings will stay on this device.': ['项目和设置会保留在本机。', '專案和設定會保留在本機。', 'プロジェクトと設定は保持されます。', '프로젝트와 설정이 유지됩니다.', 'Se conservarán proyectos y ajustes.', 'Les projets et réglages seront conservés.', 'Projekte und Einstellungen bleiben erhalten.'],
  'Download service not configured': ['下载服务尚未配置', '下載服務尚未設定', 'ダウンロード未設定', '서비스 미설정', 'Servicio sin configurar', 'Service non configuré', 'Dienst nicht konfiguriert'],
  'No compatible version': ['暂无兼容版本', '暫無相容版本', '互換バージョンがありません', '호환 버전 없음', 'Sin versión compatible', 'Aucune version compatible', 'Keine kompatible Version'],
  'Signature verification failed': ['签名验证失败', '簽章驗證失敗', '署名の検証に失敗', '서명 확인 실패', 'Firma inválida', 'Signature non valide', 'Signatur ungültig'],
  'Invalid download source': ['下载来源无效', '下載來源無效', '無効な取得元', '잘못된 다운로드 출처', 'Origen no válido', 'Source non valide', 'Ungültige Quelle'],
  'Damaged package': ['安装包校验失败', '安裝包驗證失敗', 'パッケージ破損', '패키지 손상', 'Paquete dañado', 'Paquet endommagé', 'Beschädigtes Paket'],
  'Insufficient disk space': ['磁盘空间不足', '磁碟空間不足', 'ディスク容量不足', '디스크 공간 부족', 'Espacio insuficiente', 'Espace insuffisant', 'Zu wenig Speicherplatz'],
  'Cannot write files': ['无法写入文件，请检查目录权限', '無法寫入檔案，請檢查權限', '書き込み不可', '파일 쓰기 실패', 'Error de escritura', 'Écriture impossible', 'Schreibfehler'],
  'Connection timed out': ['连接超时', '連線逾時', '接続タイムアウト', '연결 시간 초과', 'Tiempo agotado', 'Délai dépassé', 'Zeitüberschreitung'],
  'Cannot reach the download service': ['无法连接下载服务', '無法連線下載服務', 'サービスに接続できません', '서비스 연결 실패', 'Servicio inaccesible', 'Service inaccessible', 'Dienst nicht erreichbar'],
  'Launch failed': ['组件启动失败', '元件啟動失敗', '起動失敗', '시작 실패', 'Error de inicio', 'Échec du lancement', 'Start fehlgeschlagen'],
}

function label(key) {
  return labels[key]?.[locales.indexOf(language().toLowerCase())] ?? t(key)
}
export const downloadsLabel = () => label('Downloads and components')
const states = {
  preparing: 'Preparing', waiting: 'Preparing', downloading: 'Downloading', verifying: 'Verifying',
  retrying: 'Retrying', installing: 'Installing', paused: 'Paused',
}
const errors = {
  space: 'Insufficient disk space', storage: 'Cannot write files', timeout: 'Connection timed out',
  signature: 'Signature verification failed', origin: 'Invalid download source', catalog: 'Invalid download source',
  configuration: 'Download service not configured', unavailable: 'No compatible version',
  archive: 'Damaged package', checksum: 'Damaged package', range: 'Damaged package', startup: 'Launch failed',
}

function errorText(code) {
  if (code?.startsWith('http-')) return 'HTTP ' + code.slice(5)
  return label(errors[code] ?? 'Cannot reach the download service')
}

const names = { 'momo-flow': 'MoMo Flow', 'momo-go': 'MoMo Go' }
const bytes = value => (value / 1048576).toFixed(1) + ' MiB'

export function DownloadProgress({ item, command, readOnly, onResume }) {
  if (!item || (!states[item.state] && !item.error)) return null
  const { state, received, total, speed, error, id } = item
  const details = [states[state] && label(states[state])]
  if (total && ['paused', 'downloading', 'retrying'].includes(state)) {
    details.push(Math.floor(received / total * 100) + '%', bytes(received) + ' / ' + bytes(total))
    if (speed) details.push(bytes(speed) + '/s', Math.ceil((total - received) / speed) + ' s')
  }
  function button(action, text) {
    return h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly,
      onClick: async () => {
        const result = await command(id, action)
        if ((action === 'resume' || action === 'retry') && result?.[id]?.state === 'idle') onResume?.()
      },
    }, label(text))
  }
  return h('div', { className: 'dsb-component-progress' },
    error ? h('span', { className: 'bt-error', role: 'alert' }, errorText(error)) :
      h('span', { role: 'status' }, details.filter(Boolean).join(' · ')),
    total && !error ? h('progress', { max: total, value: received, 'aria-label': names[id] }) : null,
    h('div', { className: 'dsb-component-actions' },
      state === 'paused' && button('resume', 'Resume'),
      error && button('retry', 'Retry'),
      (state === 'downloading' || state === 'retrying') && button('pause', 'Pause'),
      !error && state !== 'installing' && button('cancel', 'Cancel')))
}

export { label, bytes, states, names, errorText }
