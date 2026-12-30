import { language, t } from '../../../ds-bot/src/client/i18n.js'

const locales = ['zh', 'zh-tw', 'ja', 'ko', 'es', 'fr', 'de']
const copy = {
  'Changes': ['更改', '變更', '変更', '변경 사항', 'Cambios', 'Modifications', 'Änderungen'],
  'Session summary': ['摘要', '摘要', '概要', '요약', 'Resumen', 'Résumé', 'Übersicht'],
  'Side chats': ['侧边聊天', '側邊聊天', 'サイドチャット', '사이드 채팅', 'Chats laterales', 'Discussions latérales', 'Seitliche Chats'],
  'Side chat': ['侧边聊天', '側邊聊天', 'サイドチャット', '사이드 채팅', 'Chat lateral', 'Discussion latérale', 'Seitlicher Chat'],
  'No side chats': ['暂无侧边聊天', '暫無側邊聊天', 'サイドチャットはありません', '사이드 채팅이 없습니다', 'No hay chats laterales', 'Aucune discussion latérale', 'Keine seitlichen Chats'],
  '{count} side chats': ['{count} 个侧边聊天', '{count} 個側邊聊天', '{count} 件のサイドチャット', '{count}개 사이드 채팅', '{count} chats laterales', '{count} discussions latérales', '{count} seitliche Chats'],
  'View all': ['查看全部', '查看全部', 'すべて表示', '모두 보기', 'Ver todo', 'Tout afficher', 'Alle anzeigen'],
  'Close summary': ['关闭摘要', '關閉摘要', '概要を閉じる', '요약 닫기', 'Cerrar resumen', 'Fermer le résumé', 'Übersicht schließen'],
  'Back to summary': ['返回摘要', '返回摘要', '概要に戻る', '요약으로 돌아가기', 'Volver al resumen', 'Retour au résumé', 'Zurück zur Übersicht'],
  'Back to sources': ['返回来源与附件', '返回來源與附件', 'ソースと添付に戻る', '출처 및 첨부로 돌아가기', 'Volver a fuentes y adjuntos', 'Retour aux sources et pièces jointes', 'Zurück zu Quellen und Anhängen'],
  'Session subagents': ['子智能体', '子代理程式', 'サブエージェント', '하위 에이전트', 'Subagentes de la sesión', 'Sous-agents de la session', 'Unteragenten der Sitzung'],
  'Team delegations': ['团队委派', '團隊委派', 'チームへの委任', '팀 위임', 'Delegaciones del equipo', 'Délégations de l’équipe', 'Delegierte Teamaufgaben'],
  'No background jobs': ['暂无后台任务', '暫無背景工作', 'バックグラウンドジョブはありません', '백그라운드 작업이 없습니다', 'No hay tareas en segundo plano', 'Aucune tâche en arrière-plan', 'Keine Hintergrundaufgaben'],
  'Couldn’t load background jobs': ['无法加载后台任务', '無法載入背景工作', 'バックグラウンドジョブを読み込めませんでした', '백그라운드 작업을 불러오지 못했습니다', 'No se pudieron cargar las tareas en segundo plano', 'Impossible de charger les tâches en arrière-plan', 'Hintergrundaufgaben konnten nicht geladen werden'],
  'Ended': ['已结束', '已結束', '終了済み', '종료됨', 'Finalizados', 'Terminés', 'Beendet'],
  'Back to list': ['返回列表', '返回清單', '一覧に戻る', '목록으로 돌아가기', 'Volver a la lista', 'Retour à la liste', 'Zurück zur Liste'],
  'Continue conversation': ['继续对话', '繼續對話', '会話を続ける', '대화 계속하기', 'Continuar conversación', 'Continuer la conversation', 'Gespräch fortsetzen'],
  '{count} steps': ['{count} 条记录', '{count} 筆記錄', '{count} 件の記録', '{count}개 기록', '{count} registros', '{count} événements', '{count} Einträge'],
  'Deliverables and activity will appear here as you work.': ['交付物和任务进度会显示在这里。', '交付成果和工作進度會顯示在這裡。', '成果物や作業状況がここに表示されます。', '작업 결과물과 활동이 여기에 표시됩니다.', 'Los entregables y la actividad aparecerán aquí mientras trabajas.', 'Les livrables et l’activité apparaîtront ici au fil du travail.', 'Ergebnisse und Aktivitäten erscheinen hier während der Arbeit.'],
  'Active': ['活跃', '活躍', '動作中', '활성', 'Activos', 'Actifs', 'Aktiv'],
  'Finished': ['已结束', '已結束', '終了済み', '종료됨', 'Finalizados', 'Terminés', 'Beendet'],
  'No active subagents': ['暂无活跃的子智能体', '暫無活躍的子代理程式', '動作中のサブエージェントはありません', '활성 하위 에이전트가 없습니다', 'No hay subagentes activos', 'Aucun sous-agent actif', 'Keine aktiven Unteragenten'],
  'No finished subagents': ['暂无已结束的子智能体', '暫無已結束的子代理程式', '終了済みのサブエージェントはありません', '종료된 하위 에이전트가 없습니다', 'No hay subagentes finalizados', 'Aucun sous-agent terminé', 'Keine beendeten Unteragenten'],
  'No subagents': ['暂无子智能体', '暫無子代理程式', 'サブエージェントはありません', '하위 에이전트가 없습니다', 'No hay subagentes', 'Aucun sous-agent', 'Keine Unteragenten'],
  'Couldn’t load subagents': ['无法加载子智能体', '無法載入子代理程式', 'サブエージェントを読み込めませんでした', '하위 에이전트를 불러오지 못했습니다', 'No se pudieron cargar los subagentes', 'Impossible de charger les sous-agents', 'Unteragenten konnten nicht geladen werden'],
  'Show {count} more': ['再显示 {count} 个', '再顯示 {count} 個', 'さらに {count} 件表示', '{count}개 더 보기', 'Mostrar {count} más', 'Afficher {count} de plus', '{count} weitere anzeigen'],
  'Assigned by {name}': ['由 {name} 委派', '由 {name} 委派', '{name} が委任', '{name} 님이 위임', 'Asignado por {name}', 'Attribué par {name}', 'Zugewiesen von {name}'],
  'Back to subagents': ['返回子智能体列表', '返回子代理程式清單', 'サブエージェント一覧に戻る', '하위 에이전트 목록으로 돌아가기', 'Volver a los subagentes', 'Retour aux sous-agents', 'Zurück zu den Unteragenten'],
  'Sources and attachments': ['来源与附件', '來源與附件', 'ソースと添付', '출처 및 첨부', 'Fuentes y adjuntos', 'Sources et pièces jointes', 'Quellen und Anhänge'],
  'Locate message': ['定位到消息', '跳至訊息', 'メッセージに移動', '메시지로 이동', 'Ir al mensaje', 'Aller au message', 'Zur Nachricht springen'],
  'Workspace changes': ['工作区更改', '工作區變更', 'ワークスペースの変更', '작업 공간 변경 사항', 'Cambios del espacio de trabajo', 'Modifications de l’espace de travail', 'Arbeitsbereichsänderungen'],
  'Couldn’t load workspace changes': ['无法加载工作区更改', '無法載入工作區變更', 'ワークスペースの変更を読み込めませんでした', '작업 공간 변경 사항을 불러오지 못했습니다', 'No se pudieron cargar los cambios del espacio de trabajo', 'Impossible de charger les modifications de l’espace de travail', 'Arbeitsbereichsänderungen konnten nicht geladen werden'],
  'Earlier workspace changes': ['较早的工作区更改', '較早的工作區變更', '以前のワークスペースの変更', '이전 작업 공간 변경 사항', 'Cambios anteriores del espacio de trabajo', 'Modifications précédentes de l’espace de travail', 'Frühere Arbeitsbereichsänderungen'],
  'Generated image': ['生成图片', '生成的圖片', '生成画像', '생성된 이미지', 'Imagen generada', 'Image générée', 'Generiertes Bild'],
  'Open full trajectory': ['打开完整轨迹', '開啟完整軌跡', '実行履歴をすべて開く', '전체 실행 기록 열기', 'Abrir el recorrido completo', 'Ouvrir le parcours complet', 'Vollständigen Verlauf öffnen'],
  'No trajectory events in loaded history': ['已加载的会话记录中暂无轨迹', '已載入的工作階段記錄中暫無軌跡', '読み込んだ履歴に実行記録がありません', '불러온 기록에 실행 내역이 없습니다', 'No hay eventos del recorrido en el historial cargado', 'Aucun événement du parcours dans l’historique chargé', 'Keine Ablaufereignisse im geladenen Verlauf'],
  'Counts reflect loaded history': ['统计基于已加载的会话记录', '統計以已載入的工作階段記錄為準', '件数は読み込み済みの履歴に基づきます', '수량은 불러온 기록을 기준으로 합니다', 'Los recuentos reflejan el historial cargado', 'Les totaux reflètent l’historique chargé', 'Anzahlen beziehen sich auf den geladenen Verlauf'],
  'Couldn’t load this conversation': ['无法加载这段会话', '無法載入這段對話', 'この会話を読み込めませんでした', '이 대화를 불러오지 못했습니다', 'No se pudo cargar esta conversación', 'Impossible de charger cette conversation', 'Dieses Gespräch konnte nicht geladen werden'],
  '{count} active': ['{count} 个活跃', '{count} 個活躍', '{count} 件動作中', '{count}개 활성', '{count} en curso', '{count} en cours', '{count} aktiv'],
  '{count} finished': ['{count} 个已结束', '{count} 個已結束', '{count} 件終了済み', '{count}개 종료', '{count} sin actividad', '{count} terminés', '{count} beendet'],
  '{count} unavailable': ['{count} 个不可查看', '{count} 個無法查看', '{count} 件表示不可', '{count}개 볼 수 없음', '{count} sin acceso', '{count} indisponibles', '{count} nicht verfügbar'],
}

export const agentSummaryTranslation = (locale, key) => Object.hasOwn(copy, key)
  ? copy[key][locales.indexOf(locale.toLowerCase().split('-')[0])]
  : undefined

export function summaryText(key, params) {
  const template = agentSummaryTranslation(language(), key)
  return template ? template.replace(/\{(\w+)\}/g, (token, name) => params?.[name] ?? token) : t(key, params)
}
