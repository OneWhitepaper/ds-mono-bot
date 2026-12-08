export const MAX_IMAGE_OUTPUTS = 10

const QUOTES = /```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|^\s*>.*$/gm
const EN_NUMBER = 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty'
const EN_QUANTITY = `\\d+|${EN_NUMBER}|a few|multiple|several|another|an?`
const EN_OUTPUT = 'images?|pictures?|photos?|photographs?|illustrations?|artworks?|posters?|logos?|icons?|wallpapers?|banners?|sketch(?:es)?|portraits?|diagrams?|watercolou?rs?|versions?|variants?|variations?'
const EN_EMBEDDED_OUTPUT = /\b(?:into|on|in|inside|within|of|from|with|using)\s+(?:it|them|(?:(?:this|that|the|same)\s+){1,2}(?:canvas|images?|pictures?|photos?|illustrations?|posters?|artwork|collage|composition|references?))\b/i
const EN_GENERATE = 'generate|create|make|produce|render|draw|design|paint|sketch|illustrate|deliver|give|output|provide'
const EN_ACTION = new RegExp(`^(?:(?:and|please|kindly|(?:can|could|would|will) you|i (?:want|need) you to|help me|go ahead and)\\s+)*(?:${EN_GENERATE})\\s+(?:me\\s+)?`, 'i')
const EN_LEADING_COUNT = new RegExp(`^(?:(?:a (?:set|batch) of|exactly|up to|at most)\\s+)?(${EN_QUANTITY})\\s+`, 'i')
const EN_OUTPUT_WORD = new RegExp(`\\b(?:${EN_OUTPUT})\\b`, 'i')
const EN_SUBJECT = /\b(?:about|based\s+on|by|for|from|into|on|of|using|with|in|show(?:ing)?|include|containing)\b/i
const EN_NON_OUTPUT = /\b(?:reference|source|existing|attached|uploaded|prompts?|captions?|descriptions?|tutorials?|options?|scripts?|instructions?|lists?|code)\b/i
const EN_CONTINUATION = new RegExp(`^and\\s+(?=(?:${EN_QUANTITY})\\s+)`, 'i')
const CONJUNCT = `(?=\\band\\s+(?:${EN_GENERATE}|write|explain|describe|suggest|list|${EN_QUANTITY})\\s+)`
const BREAK = new RegExp(`[，,。.;；！!\\n]|(?<=\\?)|\\b(?:and then|then)\\b|然后|并且|同时|接着|并(?=写|撰写|附上|提供|给出)|${CONJUNCT}`, 'i')
const CAPABILITY_QUESTION = /^(?:(?:and\s+)?(?:can|could|would|will) you\b|(?:你\s*)?(?:可不可以|能不能|能否|可以|能))|(?:吗|么)$/i
const ZH_COMPOSE = /^(?:(?:用|把|将|基于|参考|根据)[^，,。.;；！!？?\n]{1,65}?)?(?:(?:那就|那|可以的话|你|现在|直接|也|一次性?|一口气|批量|可以|能否|能不能|能|麻烦|请|帮我|给我|替我|为我|来|试着|先|再|顺便|用(?:生图|图像生成)工具)\s*)*(?:生成|制作|绘制|画|做|设计|产出|输出|给我|提供|生图[：:]|出图[：:])\s*/
const ZH_EDIT_OUTPUT = /^(?:把|将)[^，,。.;；！!？?\n]{1,70}?(?:改成|改为|变成|转换成|转换为|拆成|分成|重做成)(?=\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+|几|多|若干)\s*(?:张(?:新)?(?:图|照片|插画)|幅(?:新)?(?:图|画|插画)|个(?:版本|变体|样式)))/
const ZH_CONTINUATION = /(?:和|及|与)(?=(?:另)?(?:一|1|两|二|三|四|五|六|七|八|九|十|\d+)\s*[张幅])/
const ZH_REPEATED = /(?=并(?:生成|做|制作|绘制|画|设计|产出))/
const ZH_LEADING_COUNT = /^(?:(?:正好|只能|只要|最多|至少|同样)\s*)?(\d+|[零〇一二两三四五六七八九十百千万]+|多|几|若干)\s*(张|幅|个(?=\s*(?:版本|变体|样式|海报|图标|图像|图案)))/
const ZH_SUBJECT = /(?:里(?:面|头)?有|内含|内部|里面|画面(?:中|里)|内容是|包含|画着|有|附带|中的?|里的?)/
const ZH_NON_OUTPUT = /(?:参考图|原图|源图|上传的图|附件图|提示词|描述|说明|配文|文案|步骤|教程|代码|源码|需求|规范|组件|HTML|CSS|JSX)/i
const ZH_DIGITS = '零一二三四五六七八九'

function outputQuantity(text) {
  const collection = /^一(?:组|套|系列|批)\s*/.exec(text)
  if (collection) {
    const target = text.slice(collection[0].length).split(ZH_SUBJECT, 1)[0]
    if (!ZH_NON_OUTPUT.test(target) && /(?:图像|图片|照片|插图|海报|图标|壁纸|肖像|图$|(?:商品|产品|电商)详情页)/.test(target)) return MAX_IMAGE_OUTPUTS
  }
  const chinese = ZH_LEADING_COUNT.exec(text)
  if (chinese) {
    if (ZH_NON_OUTPUT.test(text.slice(chinese[0].length).split(ZH_SUBJECT, 1)[0])) return undefined
    const quantity = chinese[1].replace('两', '二').replace('〇', '零')
    const digit = ZH_DIGITS.indexOf(quantity)
    if (digit >= 0) return digit
    return /^\d/.test(quantity) ? Math.min(MAX_IMAGE_OUTPUTS, Number(quantity)) : MAX_IMAGE_OUTPUTS
  }
  const english = EN_LEADING_COUNT.exec(text)
  if (!english) return undefined
  const quantity = english[1].toLowerCase()
  const specification = text.slice(english[0].length)
  if (/^\d/.test(quantity) && /^(?:[x×]|by|:|px\b|pixels?\b|mm\b|cm\b|inches?\b|k\b)\s*\d*/i.test(specification)) return undefined
  const target = specification.split(EN_SUBJECT, 1)[0]
  const word = EN_OUTPUT_WORD.exec(target)
  if (!word || EN_NON_OUTPUT.test(target) || EN_EMBEDDED_OUTPUT.test(specification.slice(word.index + word[0].length))) return undefined
  if (['a few', 'multiple', 'several'].includes(quantity)) return MAX_IMAGE_OUTPUTS
  if (['a', 'an', 'another'].includes(quantity)) return 1
  return Math.min(MAX_IMAGE_OUTPUTS, /^\d/.test(quantity) ? Number(quantity) : EN_NUMBER.split('|').indexOf(quantity))
}

// This limits spend after the normal image-intent check has admitted the request.
export function requestedImageCount(text, isVisualCommand) {
  const input = text.replace(QUOTES, ' ').normalize('NFKC').trim()
  let commanded = 0
  let additional = 0
  let listed = 0
  let total
  let ceiling = MAX_IMAGE_OUTPUTS
  let sawQuantity = false
  let imageCommand = false
  for (const part of input.split(BREAK).flatMap(piece => piece.split(ZH_REPEATED))) {
    const clause = part.replace(/\?$/, '').trim()
    if (!clause) continue
    const visual = isVisualCommand?.(clause) ?? true
    if (!visual && (part.endsWith('?') || CAPABILITY_QUESTION.test(clause))) continue
    const limit = /^(?:(?:这次|本次|现在)\s*)?(?:(?:只要|只需(?:要)?|仅要|仅需(?:要)?|最多|至多|不要超过|不超过)\s*|先(?:给我|提供|输出)\s*)(.*)$/.exec(clause)
    if (limit) {
      const quantity = outputQuantity(limit[1])
      if (quantity !== undefined) ceiling = Math.min(ceiling, quantity)
      continue
    }
    const summary = /^(?:(?:一共|总共|总计|合计|共)\s*|(?:in total|altogether)\s+)(.*)$|^(.+?)\s+(?:in total|altogether)$/i.exec(clause)
    if (summary) {
      const quantity = outputQuantity(summary[1] ?? summary[2])
      if (quantity !== undefined) total = Math.min(total ?? MAX_IMAGE_OUTPUTS, quantity)
      continue
    }
    const unnamed = clause.replace(/^(?:(?:please)\s+)?(?:\/image|\/edit-image|\/画图|\/改图)\s+/i, '')
    const content = unnamed.replace(EN_ACTION, '').replace(ZH_REPEATED.test(clause) ? /^并/ : /$^/, '').replace(ZH_COMPOSE, '').replace(ZH_EDIT_OUTPUT, '')
    if (content !== clause) {
      const outputs = /^(?:[零〇一二两三四五六七八九十百千万]+|\d+)\s*[张幅]/.test(content) && !ZH_SUBJECT.test(content)
        ? content.split(ZH_CONTINUATION).map(part => part.replace(/^另/, '')) : [content]
      const quantity = outputQuantity(outputs[0])
      if (quantity !== undefined) {
        commanded += quantity + outputs.slice(1).reduce((sum, part) => sum + (outputQuantity(part) ?? 0), 0)
        sawQuantity = true
        imageCommand = true
      } else if (visual) {
        commanded++
        imageCommand = true
      }
    } else if (imageCommand && EN_CONTINUATION.test(clause) && listed === 0) {
      additional += outputQuantity(clause.replace(EN_CONTINUATION, '')) ?? 0
    } else if (imageCommand && /^(?:另(?:一|1)\s*[张幅]|another\s+)/i.test(clause)) {
      if (clause.startsWith('另') || outputQuantity(clause) === 1) listed += listed === 0 ? 2 : 1
    } else if (imageCommand && /^(?:一|1)\s*[张幅]/.test(clause) && outputQuantity(clause) === 1) {
      listed++
    }
  }
  if (total !== undefined) return Math.min(total, ceiling)
  if (sawQuantity && commanded === 0) return 0
  return Math.min(ceiling, Math.max(1, commanded + additional, listed))
}
