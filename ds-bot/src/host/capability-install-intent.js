import { parseInstallInput } from './capability-install-input.js'

// Discussion and ambiguous prose still get a review card; only a whole, direct
// local request may authorize one exact source in the current context.
export function directInstallSource(text) {
  if (typeof text !== 'string') return null
  const line = text.trim()
  const english = /^(?:please\s+)?(?:install|add)\s+(?:(?:(?:the|a|an)\s+)?(skill|mcp(?:\s+server)?|(?:dsh\s+)?plugin)\b\s*(?:[:：]\s*|from\s+)?|from\s+)?/iu.exec(line)
  const chinese = /^(?:请\s*)?(?:(?:帮我|给我|为我)\s*)?(?:安装|添加)(?:一下|一个|这个)?\s*(?:(技能|mcp(?:\s*(?:服务器|服务))?|(?:dsh\s*)?插件|能力包)\s*)?[:：]?\s*/iu.exec(line)
  const prefix = english ?? chinese
  if (!prefix) return null
  const rawInput = line.slice(prefix[0].length).trim()
  const reviewError = () => Object.assign(new Error('Review this installation source in Skills & MCP. Use named placeholders for credentials.'), { code: 'bot/invalid' })
  const credentialError = () => Object.assign(new Error('Use the secure credential fields in Skills & MCP instead of sending credentials in chat.'), { code: 'bot/invalid' })
  const sourceStart = rawInput.replace(/^`+(?:(?:json|bash|sh|shell|text)[ \t]*\r?\n)?/iu, '').trimStart().slice(0, 256).replace(/['"]/g, '').trimStart()
  if (!prefix[1] && !/^(?:https?:\/\/|(?:npx|npm|pnpm|uvx?|dsh)\b|[a-z][\w.-]*\s+mcp\s+(?:add|install)\b|\{)/iu.test(sourceStart)) {
    if (text.length > 24_576) return null
    // Classification is only a guard; unusual quoting still uses the source parser.
    try { parseInstallInput(rawInput) } catch (error) {
      if (error?.reason === 'credential') throw credentialError()
      return null
    }
  }
  if (text.length > 24_576) throw reviewError()
  const label = prefix[1]?.toLowerCase()
  const kind = label ? /skill|技能/u.test(label) ? 'skill' : /mcp/u.test(label) ? 'mcp' : 'plugin' : undefined
  const input = rawInput
    .replace(/^```(?:json|bash|sh|shell|text)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu, '$1').replace(/^`([^`]+)`$/u, '$1').trim()
  if (!input) throw reviewError()
  try {
    const parsed = parseInstallInput(input, { kind })
    if (/[\u3400-\u9fff？。]/u.test(input) || /\b(?:then|afterwards|also)\b/iu.test(input)) return null
    if (parsed.candidates?.length) return null
    return { input, kind: parsed.kind }
  } catch (error) {
    if (error?.reason === 'credential') throw credentialError()
    throw reviewError()
  }
}
