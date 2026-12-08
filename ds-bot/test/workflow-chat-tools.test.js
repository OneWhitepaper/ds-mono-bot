import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkflowChatTools, installWorkflowChatTools, workflowRunText } from '../src/host/workflows/chat-tools.js'

test('workflow tools route through the trusted Agent API and normalize nested resumes', async () => {
  const calls = []
  const agent = { session: { id: 'real-session' } }
  const service = { async modelAction(action, args, exec) { calls.push({ action, args, agent: exec.agent }); return { status: 'done', steps: [] } } }
  const tools = createWorkflowChatTools(service)
  assert.deepEqual(tools.map(tool => tool.name), ['propose_workflow', 'list_workflows', 'read_workflow', 'run_workflow', 'workflow_edit'])
  await tools.find(tool => tool.name === 'run_workflow').execute({ args: { resume: 'paused-token', response: { answer: 'back' } } }, { agent })
  assert.equal(calls[0].action, 'resume')
  assert.equal(calls[0].args.resume, 'paused-token')
  assert.equal(calls[0].args.response, '{"answer":"back"}')
  assert.equal(calls[0].agent, agent)
})

test('workflow result text hands judgement back and does not invite unverified retry', () => {
  assert.match(workflowRunText({ status: 'waiting', steps: [], requiresInput: { type: 'decide', prompt: 'Choose the route', resumeToken: 'fresh' } }), /run_workflow.*fresh/s)
  const failure = workflowRunText({ status: 'needs_verification', steps: [], error: { message: 'Tool outcome unknown' }, resumeToken: 'fresh' })
  assert.match(failure, /Verify/)
  assert.doesNotMatch(failure, /automatically retry/i)
})

test('eligible empty conversations can propose their first workflow and saved workflows add execution tools', async () => {
  const registered = []
  const handlers = new Map()
  const prompts = []
  const agent = { session: { id: 'top-agent' }, ctx: { tools: { register(tool) { registered.push(tool); return () => {} } } } }
  let visible = []
  const service = { async catalogFor() { return { items: visible } }, onChanged: () => () => {} }
  const rt = { ctx: {
    get: name => name === 'agents' ? { list: () => [agent] } : undefined,
    on(name, handler) { handlers.set(name, handler); return () => {} },
    effect(run) { run() },
    systemPrompt: { section(value) { prompts.push(value); return () => {} } },
  } }
  const sync = installWorkflowChatTools(rt, service)
  await sync(agent)
  assert.deepEqual(registered.map(tool => tool.name), ['propose_workflow'])
  assert.match(prompts[0].text({ agent }), /propose_workflow/)
  visible = [{ id: 'saved', status: 'active', title: 'Ship report', summary: 'Write the report' }]
  await sync(agent)
  assert.equal(registered.length, 6)
  assert.match(prompts[0].text({ agent }), /Ship report/)
  assert.equal(prompts[0].text({ agent: { session: { id: 'unrelated' } } }), '')
})
