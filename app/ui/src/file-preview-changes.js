import { createElement as h, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { TextDiffBody } from './changes-review.js'
import { buildDiffHunks, computeLineDiff, computeLineDiffAsync, isLargeDiff } from './myers-diff.js'

const PREFIX = { add: '+', del: '-', ctx: ' ' }

function reviewDiff(result) {
  if (result.added === 0 && result.removed === 0) return { hunks: [] }
  const { rows } = result
  const hunks = buildDiffHunks(rows).filter(block => block.type === 'hunk').map(block => {
    const part = rows.slice(block.start, block.end)
    return {
      oldStart: part.find(row => row.oldNum !== undefined)?.oldNum ?? (rows[block.start - 1]?.oldNum ?? 0),
      newStart: part.find(row => row.newNum !== undefined)?.newNum ?? (rows[block.start - 1]?.newNum ?? 0),
      oldLines: part.filter(row => row.oldNum !== undefined).length,
      newLines: part.filter(row => row.newNum !== undefined).length,
      lines: part.map(row => PREFIX[row.kind] + row.text),
    }
  })
  return { hunks }
}

export function usePreviewBaseline(key, completeText) {
  const [baseline, setBaseline] = useState(null)
  useLayoutEffect(() => {
    if (typeof completeText === 'string') {
      setBaseline(previous => previous?.key === key ? previous : { key, text: completeText })
    }
  }, [key, completeText])
  const current = baseline?.key === key ? baseline.text : null
  return {
    baseline: current,
    markReviewed: () => {
      if (typeof completeText === 'string') setBaseline({ key, text: completeText })
    },
  }
}

export function FilePreviewChanges({ baseline, source, path }) {
  const [asyncResult, setAsyncResult] = useState(null)
  const ready = typeof baseline === 'string' && typeof source === 'string'
  const large = ready && baseline !== source && isLargeDiff(baseline, source)
  const immediate = useMemo(() => {
    if (large || !ready) return null
    return baseline === source ? { hunks: [] } : reviewDiff(computeLineDiff(baseline, source))
  }, [baseline, source, ready, large])

  useEffect(() => {
    if (!large) return undefined
    const controller = new AbortController()
    void computeLineDiffAsync(baseline, source, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setAsyncResult({ baseline, source, diff: reviewDiff(result) })
    }, () => {
      if (!controller.signal.aborted) setAsyncResult({ baseline, source, error: true })
    })
    return () => { controller.abort() }
  }, [baseline, source, large])

  if (!ready) return h('div', { className: 'dsb-rp-empty' }, t('File truncated for preview'))
  const computed = large && asyncResult?.baseline === baseline && asyncResult.source === source ? asyncResult : null
  if (computed?.error) return h('div', { className: 'dsb-rp-error', role: 'alert' }, t('Preview unavailable in this environment'))
  const diff = immediate ?? computed?.diff
  return diff ? h(TextDiffBody, { diff, filePath: path, viewMode: 'unified', wrap: true })
    : h('div', { className: 'dsb-rp-empty', role: 'status' }, t('Loading…'))
}
