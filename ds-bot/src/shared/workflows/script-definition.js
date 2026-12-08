import { z } from 'zod'
import { SUMMARY_MAX, WORKFLOW_MAX_BYTES, workflowSchema } from './format.js'

export const SCRIPT_RUNTIME = Object.freeze({ name: 'psychoscript', version: '0.12.0' })
export const SCRIPT_SOURCE_MAX_BYTES = 32 * 1024
export const isScriptWorkflow = workflow => workflow?.kind === 'script'

const encoding = new TextEncoder()
const reserved = new Set(['__proto__', 'prototype', 'constructor'])
const inputName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).refine(name => !reserved.has(name))
const input = z.object({ default: z.json().optional(), label: z.string().max(80).optional() }).strict()
export const scriptDefinitionSchema = z.object({
  version: z.literal(1),
  kind: z.literal('script'),
  summary: z.string().min(1).max(SUMMARY_MAX),
  args: z.record(inputName, input),
  source: z.string().min(1).max(SCRIPT_SOURCE_MAX_BYTES)
    .refine(value => value.trim().length > 0 && encoding.encode(value).length <= SCRIPT_SOURCE_MAX_BYTES, 'Source must fit in 32 KiB.'),
  runtime: z.object({ name: z.literal(SCRIPT_RUNTIME.name), version: z.literal(SCRIPT_RUNTIME.version) }).strict(),
}).strict().refine(value => encoding.encode(JSON.stringify(value)).length <= WORKFLOW_MAX_BYTES, 'Workflow data is too large.')

export const workflowDefinitionSchema = z.union([workflowSchema, scriptDefinitionSchema])
