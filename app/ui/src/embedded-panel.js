// Native child views paint above the entire renderer, including portalled menus.
const overlays = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[aria-modal="true"]'

export function watchEmbeddedPanel(element, request, scrollport) {
  const doc = element.ownerDocument
  const win = doc.defaultView
  let previous
  let frame
  const measure = () => {
    const box = element.getBoundingClientRect()
    const covered = doc.hidden || box.width < 1 || box.height < 1 ||
      Array.from(doc.querySelectorAll(overlays)).some(node => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && rect.left < box.right && rect.right > box.left
          && rect.top < box.bottom && rect.bottom > box.top
      })
    if (covered) {
      if (previous) void request('hide')
      previous = undefined
      return
    }
    const { x, y, width, height } = box
    const next = { x, y, width, height }
    if (scrollport) {
      const bounds = scrollport.getBoundingClientRect()
      next.clip = { x: bounds.x, y: bounds.y, width: scrollport.clientWidth, height: scrollport.clientHeight }
    }
    if (previous && sameBox(previous, next) && sameBox(previous.clip, next.clip)) return
    previous = next
    void request('show', previous)
  }
  const schedule = () => {
    if (frame) return
    frame = win.requestAnimationFrame(() => { frame = undefined; measure() })
  }
  const resize = new win.ResizeObserver(measure)
  const mutations = new win.MutationObserver(schedule)
  resize.observe(element)
  if (scrollport) {
    resize.observe(scrollport)
    scrollport.addEventListener('scroll', schedule)
  }
  mutations.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['role', 'aria-modal', 'hidden'] })
  win.addEventListener('resize', schedule)
  doc.addEventListener('visibilitychange', measure)
  measure()
  return () => {
    win.cancelAnimationFrame(frame)
    resize.disconnect()
    mutations.disconnect()
    scrollport?.removeEventListener('scroll', schedule)
    win.removeEventListener('resize', schedule)
    doc.removeEventListener('visibilitychange', measure)
    if (previous) void request('hide')
  }
}

function sameBox(a, b) {
  return a === b || (a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
}
