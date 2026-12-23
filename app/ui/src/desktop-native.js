const SINGLE_LINE_FIELDS = new Set(['text', 'search', 'url', 'email'])

export function installShortInputSpellcheck(doc) {
  const onFocus = (event) => {
    const field = event.composedPath()[0] ?? event.target
    if (field?.tagName === 'INPUT' && SINGLE_LINE_FIELDS.has(field.type) && !field.hasAttribute('spellcheck')) {
      field.spellcheck = false
    }
  }
  doc.addEventListener('focusin', onFocus)
  return () => doc.removeEventListener('focusin', onFocus)
}
