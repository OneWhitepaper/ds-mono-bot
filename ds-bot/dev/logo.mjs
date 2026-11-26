import { writeFileSync } from 'node:fs'
import { MOMO_NAME, MOMO_ACCENT, MOMO_MARK_PATH, MOMO_MARK_STROKE_WIDTH, MOMO_MARK_EYES } from '../src/shared/brand.js'

for (const [mode, ink] of [['', '#141414'], ['-dark', '#f2f2f2']]) {
  const eyes = MOMO_MARK_EYES.map(({cx,cy,r}) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`).join('')
  const mark = `<g transform="translate(4 12)" fill="${MOMO_ACCENT}"><path d="${MOMO_MARK_PATH}" fill="none" stroke="${MOMO_ACCENT}" stroke-width="${MOMO_MARK_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>${eyes}</g>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="430" height="88" viewBox="0 0 430 88" role="img" aria-label="${MOMO_NAME}">${mark}<text x="92" y="59" fill="${ink}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="48" font-weight="600" letter-spacing="-1.5">${MOMO_NAME}</text></svg>\n`
  writeFileSync(new URL(`../../docs/images/logo${mode}.svg`, import.meta.url), svg)
}
console.log('logo: wrote original MoMo bot wordmarks')
