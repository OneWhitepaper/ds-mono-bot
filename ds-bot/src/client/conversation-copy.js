const keys = [
  'Search scope', 'All conversations', 'From date', 'To date',
  'Some history could not be searched. Try again to include it.',
  'The original message is unavailable. Nearby saved messages are shown.',
  'Find messages across current and archived conversations.', 'Open conversation',
  'Conversation notes', 'These notes apply only to this conversation. Bot-wide memory is shared separately.',
  'No conversation notes yet.', 'Cancel edit', 'Add a note for this conversation', 'Conversation note', 'Confirm delete', 'Untitled conversation',
]
const dictionary = values => Object.fromEntries(keys.map((key, index) => [key, values[index]]))

export const CONVERSATION_COPY = {
  zh: dictionary([
    '搜索范围', '全部会话', '开始日期', '结束日期',
    '部分历史暂时无法搜索，请重试以包含这些记录。',
    '原消息暂不可用，以下显示附近已保存的消息。',
    '搜索当前会话和已归档会话中的消息。', '打开会话',
    '会话记忆', '这些记忆仅用于当前会话；Bot 通用记忆单独共享。',
    '还没有会话记忆。', '取消编辑', '添加当前会话的记忆', '会话记忆内容', '确认删除', '未命名会话',
  ]),
  ja: dictionary([
    '検索範囲', 'すべての会話', '開始日', '終了日',
    '一部の履歴を検索できませんでした。再試行してください。',
    '元のメッセージは利用できません。周辺の保存済みメッセージを表示しています。',
    '現在およびアーカイブ済みの会話を検索します。', '会話を開く',
    '会話のメモ', 'このメモはこの会話だけに適用されます。Bot 全体の記憶は別に共有されます。',
    'この会話のメモはまだありません。', '編集を取り消す', 'この会話のメモを追加', '会話のメモ', '削除を確認', '無題の会話',
  ]),
  ko: dictionary([
    '검색 범위', '모든 대화', '시작 날짜', '종료 날짜',
    '일부 기록을 검색하지 못했습니다. 다시 시도해 주세요.',
    '원본 메시지를 사용할 수 없어 주변의 저장된 메시지를 표시합니다.',
    '현재 대화와 보관된 대화의 메시지를 검색합니다.', '대화 열기',
    '대화 메모', '이 메모는 현재 대화에만 적용됩니다. Bot 공통 기억은 별도로 공유됩니다.',
    '아직 대화 메모가 없습니다.', '편집 취소', '이 대화의 메모 추가', '대화 메모', '삭제 확인', '제목 없는 대화',
  ]),
  es: dictionary([
    'Ámbito de búsqueda', 'Todas las conversaciones', 'Desde', 'Hasta',
    'No se pudo buscar en parte del historial. Vuelve a intentarlo.',
    'El mensaje original no está disponible. Se muestran los mensajes guardados cercanos.',
    'Busca mensajes en conversaciones actuales y archivadas.', 'Abrir conversación',
    'Notas de la conversación', 'Estas notas solo se aplican a esta conversación. La memoria general del Bot se comparte por separado.',
    'Aún no hay notas de esta conversación.', 'Cancelar edición', 'Añadir una nota a esta conversación', 'Nota de la conversación', 'Confirmar eliminación', 'Conversación sin título',
  ]),
  fr: dictionary([
    'Périmètre de recherche', 'Toutes les conversations', 'Date de début', 'Date de fin',
    'Une partie de l’historique n’a pas pu être recherchée. Réessayez.',
    'Le message original est indisponible. Les messages enregistrés voisins sont affichés.',
    'Rechercher dans les conversations actuelles et archivées.', 'Ouvrir la conversation',
    'Notes de la conversation', 'Ces notes concernent uniquement cette conversation. La mémoire générale du Bot est partagée séparément.',
    'Cette conversation n’a pas encore de notes.', 'Annuler la modification', 'Ajouter une note à cette conversation', 'Note de la conversation', 'Confirmer la suppression', 'Conversation sans titre',
  ]),
  de: dictionary([
    'Suchbereich', 'Alle Unterhaltungen', 'Von Datum', 'Bis Datum',
    'Ein Teil des Verlaufs konnte nicht durchsucht werden. Bitte erneut versuchen.',
    'Die ursprüngliche Nachricht ist nicht verfügbar. Gespeicherte Nachrichten in der Nähe werden angezeigt.',
    'Nachrichten in aktuellen und archivierten Unterhaltungen suchen.', 'Unterhaltung öffnen',
    'Unterhaltungsnotizen', 'Diese Notizen gelten nur für diese Unterhaltung. Das allgemeine Bot-Gedächtnis wird getrennt geteilt.',
    'Noch keine Notizen für diese Unterhaltung.', 'Bearbeitung abbrechen', 'Notiz für diese Unterhaltung hinzufügen', 'Unterhaltungsnotiz', 'Löschen bestätigen', 'Unbenannte Unterhaltung',
  ]),
}
