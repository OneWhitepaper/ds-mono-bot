import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'

export const X_RESPONSES_URL = 'https://api.grok.com/v1/responses'
export const X_MODEL = 'grok-4.7'
export const X_SEARCH_CONNECTOR = 'x-search'
export const X_SEARCH_TOOL = 'mcp__x-search__search_public'
const MAX_QUERY = 4_000
const MAX_HANDLES = 20
const MAX_RESPONSE_BYTES = 512 * 1024
const X_TOOLS = new Set(['x_keyword_search', 'x_semantic_search', 'x_user_search', 'x_thread_fetch'])

const text = value => typeof value === 'string' ? value.trim() : ''
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function handles(value, field) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_HANDLES || !value.every(item => typeof item === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(item))) {
    throw invalid(`${field} must contain up to ${MAX_HANDLES} X handles without @`)
  }
  return value
}

function date(value, field) {
  if (value === undefined) return undefined
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : null
  if (parsed === null || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw invalid(`${field} must use a valid YYYY-MM-DD date`)
  return value
}

export function buildXSearchRequest(args) {
  const query = text(args?.query)
  if (query === '' || query.length > MAX_QUERY) throw invalid(`query must be 1-${MAX_QUERY} characters`)
  const allowed = handles(args?.allowedHandles, 'allowedHandles')
  const excluded = handles(args?.excludedHandles, 'excludedHandles')
  if (allowed !== undefined && excluded !== undefined) throw invalid('allowedHandles and excludedHandles cannot be used together')
  const fromDate = date(args?.fromDate, 'fromDate')
  const toDate = date(args?.toDate, 'toDate')
  if (fromDate !== undefined && toDate !== undefined && fromDate >= toDate) throw invalid('fromDate must be before toDate')
  const maxTurns = args?.maxTurns ?? 3
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 8) throw invalid('maxTurns must be an integer from 1 to 8')
  const tool = {
    type: 'x_search',
    ...(allowed === undefined ? {} : { allowed_x_handles: allowed }),
    ...(excluded === undefined ? {} : { excluded_x_handles: excluded }),
    ...(fromDate === undefined ? {} : { from_date: fromDate }),
    ...(toDate === undefined ? {} : { to_date: toDate }),
    ...(args?.enableImageUnderstanding === true ? { enable_image_understanding: true } : {}),
    ...(args?.enableVideoUnderstanding === true ? { enable_video_understanding: true } : {}),
  }
  return {
    model: X_MODEL,
    input: query,
    tools: [tool],
    max_turns: maxTurns,
    max_output_tokens: 4096,
    store: false,
  }
}

function responseText(body) {
  if (typeof body?.output_text === 'string') return body.output_text.trim()
  const parts = []
  for (const item of Array.isArray(body?.output) ? body.output : []) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) if (part?.type === 'output_text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n').trim()
}

function citations(body) {
  const found = new Map()
  for (const item of Array.isArray(body?.output) ? body.output : []) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      for (const annotation of Array.isArray(part?.annotations) ? part.annotations : []) {
        if (annotation?.type !== 'url_citation' || typeof annotation.url !== 'string' || !URL.canParse(annotation.url)) continue
        const url = new URL(annotation.url)
        if (url.protocol !== 'https:' || url.username || url.password || !['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.hostname)) continue
        if (!found.has(url.href)) found.set(url.href, text(annotation.title).replace(/\s+/g, ' ').slice(0, 200))
        if (found.size >= 20) return found
      }
    }
  }
  return found
}

async function readResponse(response) {
  if (response.body === null) return undefined
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    return undefined
  } finally {
    reader.releaseLock()
  }
}

export async function searchX(args, { apiKey, signal, fetch: request = fetch } = {}) {
  if (typeof apiKey !== 'string' || !/^[\x21-\x7E]+$/.test(apiKey)) return 'Connect X Search with an xAI developer key in Settings → Connectors.'
  const body = buildXSearchRequest(args)
  const timeout = AbortSignal.timeout(45_000)
  let response
  try {
    response = await request(X_RESPONSES_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
  } catch { return 'X Search could not reach xAI.' }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return `X Search failed (${response.status}).`
  }
  const data = await readResponse(response)
  if (!Array.isArray(data?.output) || !data.output.some(item => item?.type === 'custom_tool_call' && X_TOOLS.has(item.name))) {
    return 'xAI did not report running X Search.'
  }
  const answer = responseText(data)
  if (answer === '') return 'X Search returned no answer.'
  const links = citations(data)
  if (links.size === 0) return 'X Search returned no public X sources.'
  return `${answer.slice(0, 12_000)}\n\n## Sources\n\n${[...links].map(([url, title]) => `- ${title ? `${title} — ` : ''}${url}`).join('\n')}`
}

export function xSearchTool(rt, credential) {
  return defineTool({
    name: X_SEARCH_TOOL,
    description: 'Search public X posts and profiles through the billed xAI X Search API. Use this when the user requests information from X.',
    parameters: {
      query: { type: 'string', required: true, description: 'The question or search request' },
      allowedHandles: { type: 'array', items: { type: 'string' }, description: 'Only these X handles, without @, up to 20' },
      excludedHandles: { type: 'array', items: { type: 'string' }, description: 'Exclude these X handles, without @, up to 20' },
      fromDate: { type: 'string', description: 'UTC start date YYYY-MM-DD' },
      toDate: { type: 'string', description: 'UTC end date YYYY-MM-DD, exclusive' },
      maxTurns: { type: 'number', description: 'Maximum server-side search rounds, 1-8' },
      enableImageUnderstanding: { type: 'boolean', description: 'Allow image understanding for found posts' },
      enableVideoUnderstanding: { type: 'boolean', description: 'Allow video understanding for found posts' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.loadSecrets()
      const apiKey = credential(exec.agent?.id)
      if (apiKey === undefined) return 'X Search is not available to this Bot.'
      if (rt.redactSecrets(args?.query ?? '') !== (args?.query ?? '')) return 'Remove sensitive data from your X Search query.'
      return rt.redactSecrets(await searchX(args, { apiKey, signal: exec.signal, fetch: rt.config.xSearchFetch }))
    },
  })
}
