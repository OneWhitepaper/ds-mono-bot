import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { t } from './i18n.js'
import { canReadAloud, messageReader, speechText } from './read-aloud.js'

function ReadingIcon({ active }) {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    active
      ? h('rect', { x: 5, y: 5, width: 10, height: 10, rx: 2, fill: 'currentColor', stroke: 'none' })
      : [h('path', { key: 'speaker', d: 'M4 7h3l4-3v12l-4-3H4z' }), h('path', { key: 'sound', d: 'M14 7a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12' })])
}

export function ReadAloudButton({ text, load, prefs, actions, sessionId, className = 'bt-tool' }) {
  const owner = useRef({})
  const [state, setState] = useState(messageReader.getSnapshot)
  const readable = useMemo(() => speechText(text) !== '', [text])
  useEffect(() => messageReader.subscribe(() => setState(messageReader.getSnapshot())), [])
  useEffect(() => () => messageReader.stop(owner.current), [sessionId])
  const active = state.owner === owner.current
  if ((!readable && typeof load !== 'function') || !active && !canReadAloud(prefs, actions)) return null
  const label = active ? t('Stop reading') : t('Read aloud')
  return h('button', {
    type: 'button', className: `${className} bt-read-aloud`, 'aria-label': label, title: label,
    'aria-pressed': active, 'aria-busy': active && state.phase === 'loading',
    'data-action-ongoing': active ? '' : undefined,
    onClick: () => {
      if (active) { messageReader.stop(owner.current); return }
      void messageReader.read({
        owner: owner.current, text, load, prefs,
        synthesize: typeof actions?.synthesizeSpeech === 'function' ? (body, signal) => actions.synthesizeSpeech(body, signal) : undefined,
        reportError: () => actions?.reportError?.(new Error(t("Couldn't read the reply")), 'read-aloud'),
      })
    },
  }, h(ReadingIcon, { active }))
}
