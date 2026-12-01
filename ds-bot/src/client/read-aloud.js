import { createSpeechPlayer, replyVoice } from './speech-playback.js'
import { stripHeader } from './text.js'

export const speechText = text => stripHeader(String(text ?? ''))
  .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, '\n')
  .replace(/\$\$[\s\S]*?\$\$/g, ' ')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<[^>]*>/g, ' ')
  .split(/\r?\n/)
  .filter(line => !/^\s*\|.*\|\s*$/.test(line))
  .map(line => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/[*_`~]+/g, '').replace(/[ \t]+/g, ' ').trim())
  .filter(Boolean).join('\n')

const systemSpeech = () => globalThis.window?.speechSynthesis ?? globalThis.speechSynthesis
const systemUtterance = text => new globalThis.SpeechSynthesisUtterance(text)

export const canReadAloud = (prefs, actions) => (replyVoice(prefs)
  ? typeof actions?.synthesizeSpeech === 'function'
  : typeof systemSpeech()?.speak === 'function' && typeof globalThis.SpeechSynthesisUtterance === 'function')

// One reader per interface keeps Bot and Agent message actions from overlapping.
// Ownership also makes a late load or synthesis harmless after its row unmounts.
export function createReadAloud({ speech = systemSpeech, utterance = systemUtterance } = {}) {
  const listeners = new Set()
  let current = null
  let snapshot = { owner: null, phase: 'idle' }
  const publish = (owner, phase) => {
    snapshot = { owner, phase }
    for (const listener of listeners) listener()
  }
  const finish = (run) => {
    if (current !== run) return
    current = null
    publish(null, 'idle')
  }
  const stop = (owner) => {
    const run = current
    if (!run || owner !== undefined && owner !== run.owner) return
    current = null
    run.player?.stop()
    run.cancelSystem?.()
    publish(null, 'idle')
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    stop,
    async read({ owner, text, load, prefs, synthesize, reportError }) {
      stop()
      const run = { owner }
      current = run
      publish(owner, 'loading')
      try {
        const loaded = typeof load === 'function' ? await load() : text
        if (current !== run) return 'aborted'
        if (typeof loaded !== 'string' && (loaded?.whole !== true || typeof loaded.text !== 'string')) throw new Error('Reply is incomplete')
        const spoken = speechText(typeof loaded === 'string' ? loaded : loaded.text)
        if (!spoken) { finish(run); return 'done' }
        const voice = replyVoice(prefs)
        let outcome
        if (voice) {
          if (typeof synthesize !== 'function') throw new Error('Speech service unavailable')
          speech()?.cancel?.()
          run.player = createSpeechPlayer(async (chunk, pickedVoice, signal) => {
            if (current === run) publish(owner, 'loading')
            const clip = await synthesize({ text: chunk, voice: pickedVoice }, signal)
            if (current === run) publish(owner, 'speaking')
            return clip
          })
          outcome = await run.player.say(spoken, voice)
        } else {
          const engine = speech()
          if (!engine?.speak) throw new Error('System speech unavailable')
          outcome = await new Promise((resolve, reject) => {
            const say = utterance(spoken)
            let settled = false
            const done = result => {
              if (settled) return
              settled = true
              say.onstart = say.onend = say.onerror = null
              resolve(result)
            }
            run.cancelSystem = () => { done('aborted'); engine.cancel?.() }
            say.lang = /\p{Script=Hiragana}|\p{Script=Katakana}/u.test(spoken) ? 'ja-JP' : /\p{Script=Hangul}/u.test(spoken) ? 'ko-KR' : /\p{Script=Han}/u.test(spoken) ? 'zh-CN' : 'en-US'
            say.onstart = () => { if (current === run) publish(owner, 'speaking') }
            say.onend = () => done('done')
            say.onerror = () => done('failed')
            try { engine.cancel?.(); engine.speak(say) } catch (error) { reject(error) }
          })
        }
        if (current !== run) return 'aborted'
        finish(run)
        if (outcome === 'failed') reportError?.(new Error("Couldn't read the reply"))
        return outcome
      } catch {
        if (current !== run) return 'aborted'
        finish(run)
        reportError?.(new Error("Couldn't read the reply"))
        return 'failed'
      }
    },
  }
}

export const messageReader = createReadAloud()
