import z from '@deepseek-ai/schemastery'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry, jsonSchemaToTs } from '@deepseek-ai/dsh-tool-registry-ptc'

export const name = 'ds-bot-code-mode'
export const inject = ['tools', 'systemPrompt', 'ptcRuntime']
export const Config = z.object({
  mode: z.union([z.const('off'), z.const('hybrid'), z.const('script'), z.const('code-only')]).default('hybrid'),
  foldMcpInHybrid: z.boolean().default(false),
  maxResultChars: z.natural().min(256).default(8000),
})

const PROGRAM_TOOLS = new Set(['bash', 'pwsh', 'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'working_directory', 'web_fetch', 'web_search'])
const OUTPUTS = {
  bash: '{ kind: "foreground"; stdout: { text: string }; stderr: { text: string }; exitCode: number | null } | { kind: "background" | "promoted"; jobId: string }',
  read: '{ path: string; lines: { number: number; text: string }[]; totalLines: number }',
  grep: '{ matches: { path: string; lineNumber: number; line: string }[]; [key: string]: unknown }',
  glob: '{ paths: string[]; [key: string]: unknown }',
  edit: '{ path: string; [key: string]: unknown }',
  write: '{ path: string; [key: string]: unknown }',
  web_fetch: '{ url: string; statusCode: number; body: { kind: "html" | "text"; content: string }; truncated: boolean }',
  apply_patch: '{ phase: string; operations: unknown[]; affectedPaths: string[]; [key: string]: unknown }',
}

export const isProgramTool = tool => PROGRAM_TOOLS.has(tool.name) || tool.name.startsWith('mcp__')
const isMcpTool = tool => tool.name.startsWith('mcp__')

function withoutDescriptions(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(withoutDescriptions)
  const { description: _description, ...schema } = value
  for (const mapKey of ['properties', '$defs', 'definitions']) {
    if (schema[mapKey] && typeof schema[mapKey] === 'object' && !Array.isArray(schema[mapKey])) {
      schema[mapKey] = Object.fromEntries(Object.entries(schema[mapKey]).map(([key, child]) => [key, withoutDescriptions(child)]))
    }
  }
  for (const key of ['items', 'additionalProperties']) if (schema[key] && typeof schema[key] === 'object') schema[key] = withoutDescriptions(schema[key])
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) if (Array.isArray(schema[key])) schema[key] = schema[key].map(withoutDescriptions)
  return schema
}

export function renderCompactSdk(tools, mode = 'hybrid', programFormat = 'function-body', foldedMcp = false) {
  const selected = mode === 'code-only' ? tools : tools.filter(isProgramTool)
  const guidance = 'Use run_code for many related calls, repeated edits across files, filtering big outputs, or parallel independent operations. '
    + 'Do a whole multi-file change in one program: locate, apply_patch/edit all files, verify, return a summary. '
    + 'Print only counts, paths, or short excerpts; never raw dumps. '
    + (mode === 'hybrid' ? 'For a single simple call, use its normal tool when it is directly available. Unlisted tools are native-only. '
      : mode === 'script' ? 'Use the native tools for team communication, approvals and other interactive operations. ' : '')
    + 'Call await tools.name(args); independent read-only calls can use Promise.all, mutations run serially. '
    + 'Catch ToolCallError (toolName, message) to recover. Images are attached separately. '
    + (programFormat === 'function-body' ? 'Code is an async TypeScript function body; await and return work. ' : 'Use top-level await; top-level return is unavailable. ')
    + 'Only printed output reaches the model; print the final result with console.log and do not print intermediate results.'
  if (mode === 'hybrid' && !foldedMcp) {
    const outputs = [...selected].sort((a, b) => a.name.localeCompare(b.name))
      .map(tool => `  ${JSON.stringify(tool.name)} -> ${OUTPUTS[tool.name] ?? 'unknown'}`)
    return `${guidance}\n\ntools.<name>(args) takes the same arguments as the native tool <name>.\n\nProgram-only SDK (result shapes show common fields, not complete declarations):\n${outputs.join('\n')}`
  }
  const declarations = [...selected].sort((a, b) => a.name.localeCompare(b.name)).map(tool => {
    const description = String(tool.description ?? '').replace(/\s+/g, ' ').replaceAll('*/', '* /').slice(0, 100)
    const args = jsonSchemaToTs(withoutDescriptions(tool.parameters))
    return `  /** ${description} */\n  ${JSON.stringify(tool.name)}(args: ${args}): Promise<${OUTPUTS[tool.name] ?? 'unknown'}>;`
  })
  return `${guidance}\n\nProgram-only SDK (result shapes show common fields, not complete declarations):\n\`\`\`ts\ndeclare const tools: {\n${declarations.join('\n')}\n};\n\`\`\``
}

export function capResultText(text, maxChars) {
  const chars = Array.from(text)
  const budget = Math.max(0, Math.floor(maxChars))
  if (chars.length <= budget) return text
  let omitted = chars.length
  let marker
  let kept
  let previous
  do {
    previous = omitted
    marker = `\n[code-mode: ${omitted} characters omitted. Filter in code and return only what is needed instead of raw dumps.]\n`
    kept = Math.max(0, budget - marker.length)
    omitted = chars.length - kept
  } while (omitted !== previous)
  if (kept === 0) return Array.from(marker).slice(0, budget).join('')
  const head = Math.ceil(kept * 0.7)
  const tail = kept - head
  return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '')
}

function capContent(content, maxChars) {
  const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  const capped = capResultText(text, maxChars)
  if (capped === text) return content
  let inserted = false
  return content.flatMap(block => {
    if (block.type !== 'text') return [block]
    if (inserted) return []
    inserted = true
    return [{ ...block, text: capped }]
  })
}

export class CodeModeRegistry {
  constructor(ctx, config = {}, options = {}) {
    this.ctx = ctx
    this.config = Config(config)
    this.modeFor = options.modeFor ?? (() => this.config.mode)
    this.filterTools = typeof options.filterTools === 'function' ? options.filterTools : undefined
    if (ctx.ptcRuntime.language !== 'typescript') throw new Error('MoMo code-mode requires a TypeScript PTC runtime')
    this.native = new NativeToolRegistry('MoMo code-mode')
    this.program = new PtcToolRegistry(ctx, {
      name: 'run_code',
      description: 'Run a TypeScript program using the program-only tools SDK. Print a concise summary with inspect or console.log, not raw results.',
    })
    this.program.include({
      get: (name, scope) => this.bindings(scope).find(tool => tool.name === name),
      getAll: scope => this.bindings(scope),
    })
    // Wrap our program entry through the public ToolDefinition contract, keeping
    // runtime-owned dynamic schema getters and every dispatch/policy callback.
    const entry = this.program.get('run_code')
    this.entry = Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(entry),
      finalizeContent: { enumerable: true, value: (_exec, result) => capContent(result.content, this.config.maxResultChars) },
    })
  }

  bindings(scope) {
    const mode = this.modeFor()
    if (mode === 'off') return []
    let tools = this.native.getAll(scope).map(tool => this.native.get(tool.name, scope)).filter(Boolean)
    if (mode !== 'code-only') tools = tools.filter(isProgramTool)
    return this.filterTools ? this.filterTools(tools) : tools
  }

  register(tool) { return this.native.register(tool) }
  include(registry) { return this.native.include(registry) }

  get(name, scope) {
    const mode = this.modeFor()
    if (name === 'run_code') return mode === 'off' ? undefined : this.entry
    const tool = this.native.get(name, scope)
    return tool && this.isDirect(tool, mode) ? tool : undefined
  }

  getAll(scope) {
    const mode = this.modeFor()
    const native = this.native.getAll(scope).filter(tool => this.isDirect(tool, mode))
    return mode === 'off' ? native : [...native, this.entry]
  }

  isDirect(tool, mode) {
    if (mode === 'off') return true
    if (mode === 'hybrid') return !this.config.foldMcpInHybrid || !isMcpTool(tool)
    if (mode === 'script') return !isProgramTool(tool)
    return false
  }

  mountRoot() {
    const registry = this
    return this.ctx.effect(function* () {
      yield registry.ctx.tools.setRoot(registry)
      yield registry.ctx.systemPrompt.section({
        name: 'tools:code-mode',
        order: registry.ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
        interpolate: false,
        text: ({ scope, toolStep }) => {
          const active = toolStep ? toolStep.declares(registry.entry) : registry.ctx.tools.get('run_code', scope) === registry.entry
          return active ? renderCompactSdk(registry.program.bindings(scope, toolStep), registry.modeFor(), registry.ctx.ptcRuntime.programFormat, registry.config.foldMcpInHybrid) : ''
        },
      })
    }, 'momo-code-mode.root')
  }
}

// Keep MoMo's optional plugin exports stable while implementing DSH's registry contract.
export const CodeModeExecutor = CodeModeRegistry
export const createFallbackRegistry = () => new NativeToolRegistry('MoMo native fallback')
export const createFallbackExecutor = createFallbackRegistry

export function apply(ctx, config, options) {
  const registry = new CodeModeRegistry(ctx, config, options)
  registry.mountRoot()
  return registry
}
