const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
const rows = [
  ['Step details', '步骤详情', '步驟詳情', '手順の詳細', '단계 세부 정보', 'Detalles del paso', 'Détails de l’étape', 'Schrittdetails'],
  ['Asked', '协作请求', '協作請求', '依頼内容', '요청 내용', 'Solicitud', 'Demande', 'Auftrag'],
  ['Came back', '实际回复', '實際回覆', '実際の返信', '실제 답변', 'Respuesta recibida', 'Réponse reçue', 'Erhaltene Antwort'],
  ['Round {count}', '第 {count} 轮', '第 {count} 輪', '{count} 回目', '{count}차', 'Ronda {count}', 'Tour {count}', 'Runde {count}'],
  ['{count} rounds', '{count} 轮协作', '{count} 輪協作', '{count} 回のやり取り', '{count}회 협업', '{count} rondas', '{count} tours', '{count} Runden'],
  ['{count} attempts', '{count} 次尝试', '{count} 次嘗試', '{count} 回の試行', '{count}회 시도', '{count} intentos', '{count} tentatives', '{count} Versuche'],
  ['Done when', '完成条件', '完成條件', '完了条件', '완료 조건', 'Condición de finalización', 'Condition de réussite', 'Abschlussbedingung'],
  ['Review rounds', '复核轮数', '複核輪數', '確認の回数', '검토 횟수', 'Rondas de revisión', 'Tours de vérification', 'Prüfrunden'],
  ['Composed from current input', '根据本次输入重新生成', '根據本次輸入重新產生', '今回の入力から再生成', '현재 입력으로 다시 생성', 'Generado con la entrada actual', 'Rédigé à partir de la saisie actuelle', 'Aus aktueller Eingabe erstellt'],
  ['Undo', '撤销', '復原', '元に戻す', '실행 취소', 'Deshacer', 'Annuler la modification', 'Rückgängig'],
  ['Change undone', '已撤销修改', '已復原修改', '変更を元に戻しました', '변경을 취소했습니다', 'Cambio deshecho', 'Modification annulée', 'Änderung rückgängig gemacht'],
  ['Update workflow', '更新工作流', '更新工作流程', 'ワークフローを更新', '워크플로 업데이트', 'Actualizar flujo', 'Mettre à jour le flux', 'Arbeitsablauf aktualisieren'],
  ['Preview fix', '预览修复', '預覽修復', '修正をプレビュー', '수정 미리 보기', 'Vista previa de la corrección', 'Aperçu de la correction', 'Korrektur ansehen'],
  ['Preview new path', '预览新分支', '預覽新分支', '新しい分岐をプレビュー', '새 분기 미리 보기', 'Vista previa de la nueva ruta', 'Aperçu du nouveau chemin', 'Neuen Zweig ansehen'],
  ['Keep fix', '保存修复', '儲存修復', '修正を保存', '수정 저장', 'Guardar corrección', 'Conserver la correction', 'Korrektur speichern'],
  ['Save new path', '保存新分支', '儲存新分支', '新しい分岐を保存', '새 분기 저장', 'Guardar nueva ruta', 'Enregistrer le nouveau chemin', 'Neuen Zweig speichern'],
  ['Workflow updated', '工作流已更新', '工作流程已更新', 'ワークフローを更新しました', '워크플로가 업데이트되었습니다', 'Flujo actualizado', 'Flux mis à jour', 'Arbeitsablauf aktualisiert'],
  ['Review the recorded actions before updating this workflow.', '更新工作流前，请检查记录的操作。', '更新工作流程前，請檢查記錄的操作。', '更新前に記録された操作を確認してください。', '업데이트 전에 기록된 작업을 확인하세요.', 'Revisa las acciones registradas antes de actualizar el flujo.', 'Vérifiez les actions enregistrées avant de mettre à jour ce flux.', 'Prüfe die aufgezeichneten Aktionen vor der Aktualisierung.'],
  ['Workflow activity', '工作流动态', '工作流程動態', 'ワークフローの状況', '워크플로 활동', 'Actividad del flujo', 'Activité du flux', 'Ablaufaktivität'],
  ['Saved defaults used', '本次使用的默认值', '本次使用的預設值', '使用した既定値', '사용한 기본값', 'Valores predeterminados utilizados', 'Valeurs enregistrées utilisées', 'Verwendete Standardwerte'],
]

export const LOOP_COPY = Object.fromEntries(rows.map(([key, ...words]) => [key, Object.fromEntries(locales.map((locale, index) => [locale, words[index]]))]))
