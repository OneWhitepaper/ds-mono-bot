import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createImageGeneration, createImageTool, install } from '../src/host/image-generation.js'
import { directImageRequest } from '../src/host/image-intent.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='
const bytes = Buffer.from(PNG, 'base64')
const image = { attachmentId: 'fixture-image', mediaType: 'image/png', width: 2, height: 2, bytes: bytes.length }
const selection = { source: 'cloud', model: 'fixture-image' }
const pureRequest = '一次性生成两张跑车图，只要两张独立图片，不要拼图。'
const userMessage = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

function fixture({ nested = false } = {}) {
  const events = []
  const append = (type, data) => events.push({ type, data, seq: events.length })
  append('turn/start', { turn: 1 })
  append('user/message', userMessage(pureRequest))
  const session = { id: 'image-completion', header: { id: 'image-completion', cwd: '/fixture' }, get seq() { return events.length }, readEvents: async (start, end) => events.slice(start, end) }
  const agent = { session, model: { current: () => ({ provider: 'fixture-chat', model: 'fixture' }) } }
  const stored = []
  const requests = []
  let generate = async () => ({ data: PNG })
  const save = async input => { stored.push(input); return { ...image, attachmentId: `output-${stored.length}` } }
  const rt = {
    state: { agents: { fixture: { id: 'fixture', sessions: [session.id] } }, bots: {}, rooms: {} },
    load: async () => {}, save: async () => {}, readOnly: () => undefined,
    ctx: { get(name) {
      if (name === 'agents') return { get: id => id === agent.session?.id ? agent : undefined }
      if (name === 'attachments') return { saveImage: input => save(input), readImage: async () => ({ data: bytes }) }
    } },
    momoImageRequest: async (name, body, signal) => {
      if (name === 'image-models') return { status: 'ready', models: [{ id: selection.model, supportsEdits: true }] }
      requests.push({ name, body })
      return generate(body, signal)
    },
  }
  let service = createImageGeneration(rt)
  const identity = id => nested ? { subCallId: id, rootCallId: 'program', parentCallId: 'program' } : { callId: id }
  const start = id => append(nested ? 'tool/ptc-dispatch-start' : 'tool/call', { ...identity(id), name: 'generate_image', ...(!nested && { step: 1, turn: 1 }) })
  const result = (id, output, isError = false) => append(nested ? 'tool/ptc-dispatch' : 'tool/result', {
    ...(nested ? { ...identity(id), isError } : { message: { toolCallId: id, isError } }),
    ...(output && { meta: { kind: 'momo-image-generation', ...output } }),
  })
  const run = async id => {
    start(id)
    try {
      const output = await createImageTool(service).execute({ prompt: `a flower ${id}` }, {
        agent, signal: new AbortController().signal, callId: id, ...(nested ? { rootCallId: 'program' } : {}),
      })
      result(id, output)
      return output
    } catch (error) { result(id, undefined, true); throw error }
  }
  return { stored, requests, start, result, run,
    configure: () => service.endpoint('set', { selection }),
    restart: () => { service = createImageGeneration(rt) },
    generate: callback => { generate = callback },
  }
}

test('only explicit exclusive output instructions authorize image-only completion', () => {
  for (const text of [
    pureRequest,
    '生成一张小黄花的图片，只输出图片。',
    'Generate two images of cars, images only.',
    'Generate two pictures of cars with no accompanying text.',
    'Generate only two images of flowers, no explanation.',
  ]) assert.equal(directImageRequest(userMessage(text))?.imagesOnly, true, text)

  for (const text of [
    'Generate two images of cars.',
    '生成两张跑车图，每张单独。',
    '生成一张小黄花的图片，图上不要文字。',
    '生成一张小黄花的图片，“只要图片”是海报标题。',
    '生成一张小黄花的图片，不只是图片，还要海报文案。',
    '生成一张小黄花的图片，只要图片，另外写一句海报文案。',
    '生成一张小黄花的图片，只要图片，再解释一下设计思路。',
    '生成一张小黄花的图片，只输出图片，然后创建一个 HTML 文件展示它。',
    '生成一张小黄花的图片，只要图片，同时修复网页代码。',
    'Generate two images only, and write a caption for each.',
    'Generate two images only, then explain the composition.',
    'Generate two images only, and save a presentation file.',
    'Generate not only two images of flowers but also a description.',
    '生成两张跑车图，只要图片，每张配一句标题。',
    '生成两张跑车图，只要图片，并整理我的收件箱。',
    '生成两张跑车图，只要图片，搜索相关资料。',
    'Generate two images only, each with a title.',
    'Generate two images only and organize my inbox.',
    '生成两张跑车图并整理收件箱，只要图片。',
    'Generate two images of cars, images only, no text and organize my inbox.',
    '生成两张跑车图，只要图片，不要文案但整理我的收件箱。',
  ]) assert.notEqual(directImageRequest(userMessage(text))?.imagesOnly, true, text)

})

test('a complete numbered image specification can finish when the user asks for images only', () => {
  const brief = '生成两张跑车图：第一张是红色玩具跑车在白色摄影棚里；第二张是蓝色玩具跑车在夜晚赛道上。'
  for (const text of [
    `${brief}只要两张独立图片，不要拼图。`,
    `${brief}不要额外文字。`,
    '请画3幅花卉插图：\n第1幅是黄色向日葵；第2幅为白色百合；第3幅：蓝色绣球。仅输出图片。',
  ]) assert.equal(directImageRequest(userMessage(text))?.imagesOnly, true, text)

  for (const text of [
    brief,
    `${brief}只要两张独立图片，不要拼图，再写说明。`,
    `${brief}只要三张独立图片。`,
    '生成两张跑车图：第一张是红车。只要两张独立图片。',
    '生成两张跑车图：第一张是红车；第一张是蓝车。只要两张独立图片。',
    '生成两张跑车图：第二张是红车；第一张是蓝车。只要两张独立图片。',
    '生成两张跑车图：第一张是红车；第二张是蓝车，同时整理收件箱。只要两张独立图片。',
    '生成两张跑车图：第一张是红车；第二张是蓝车并整理收件箱。只要两张独立图片。',
    '生成两张跑车图：第一张是红车；第二张是蓝车需要配一句标题。只要两张独立图片。',
    '生成两张跑车图：第一张是红车；第二张是蓝车配一段视频。只要两张独立图片。',
    '生成两张跑车图。第一张是红车；第二张是蓝车。只要两张独立图片。',
  ]) assert.notEqual(directImageRequest(userMessage(text))?.imagesOnly, true, text)
})

test('a failed or denied sibling never turns a partial image batch into success', async () => {
  for (const nested of [false, true]) {
    const f = fixture({ nested })
    await f.configure()
    f.start('denied')
    f.result('denied', undefined, true)
    await assert.rejects(f.run('first'), /failed|usage|new message/i)
    assert.equal(f.requests.length, 0)
  }
  const f = fixture()
  await f.configure()
  const done = Promise.withResolvers()
  let dispatch = 0
  f.generate(() => ++dispatch === 1 ? done.promise : Promise.reject(new Error('fixture image failure')))
  const outcomes = Promise.allSettled([f.run('first'), f.run('second')])
  await setImmediate()
  done.resolve({ data: PNG })
  assert.deepEqual((await outcomes).map(item => item.status), ['fulfilled', 'rejected'])
  assert.equal(f.stored.length, 1)
})

for (const nested of [false, true]) {
  test(`restored ${nested ? 'PTC' : 'native'} admission counts durable success without replay`, async () => {
    const f = fixture({ nested })
    await f.configure()
    await f.run('first')
    f.restart()
    await assert.rejects(f.run('first'), /already attempted|replay/i)
    // The rejected replay is itself failed, so a fresh fixture models a clean restart.
    const fresh = fixture({ nested })
    await fresh.configure()
    fresh.start('first')
    fresh.result('first', { image, model: selection.model, source: selection.source })
    fresh.restart()
    await fresh.run('second')
    assert.equal(fresh.requests.length, 1)
  })
}

test('an older interrupted invocation cannot authorize another paid image', async () => {
  const f = fixture()
  await f.configure()
  f.start('unknown')
  await assert.rejects(f.run('second'), /interrupted|usage/i)
  assert.equal(f.requests.length, 0)
})

for (const mode of ['native', 'ptc']) {
  for (const kind of ['bot', 'agent']) {
    test(`real Harness ${mode} ${kind} concludes only finalized image-only success and preserves mixed or rejected results`, async t => {
      const { Context } = await import('@deepseek-ai/cordis')
      const { LlmAdapter, createUserMessage } = await import('@deepseek-ai/dsh-llm')
      const { LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local')
      const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('@deepseek-ai/dsh-agent-loop-testkit')
      const home = await mkdtemp(join(tmpdir(), 'momo-image-completion-'))
      const ctx = new Context()
      t.after(async () => { await ctx.fiber.dispose(); await rm(home, { recursive: true, force: true }) })
      let execution = 'parallel'
      let rejectPrompt
      let failProgram
      let boundaryAction
      const prompts = ['a red toy car', 'a blue toy car']
      if (mode === 'ptc') {
        const { PtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime')
        class ImageProgram extends PtcRuntime {
          language = 'typescript'
          isolation = 'fixture'
          programFormat = 'function-body'
          resolve(request) { return { ...request, cwd: home, timeoutMs: 5000 } }
          async run(spec) {
            const { functions } = spec.bindings.find(binding => binding.global === 'tools')
            if (execution === 'parallel') await Promise.allSettled(prompts.map(prompt => functions.generate_image({ prompt })))
            else for (const prompt of prompts) await functions.generate_image({ prompt })
            if (failProgram) throw new Error('fixture rejected the outer program')
            return { output: [{ type: 'text', text: 'Fixture image program finished.' }] }
          }
        }
        await ctx.plugin(ImageProgram)
      }
      await mountAgentLoopTestDependencies(ctx, { workingDirectory: mode === 'ptc', tools: { mode } })
      await ctx.plugin(LocalAttachmentStore, { dshHome: home })
      ctx.on('tools/post-execute', async (exec, _result, next) => {
        if (exec.name === 'generate_image' && exec.arguments.prompt === rejectPrompt) {
          await new Promise(resolve => setTimeout(resolve, 15))
          throw new Error('fixture rejected finalized image output')
        }
        if (exec.name === 'generate_image' && exec.arguments.prompt === prompts[1]) boundaryAction?.(exec.agent)
        return next()
      })
      let scripted = []
      let reply
      let modelRequests = 0
      let toolId = 0
      class ChatFixture extends LlmAdapter {
        async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 50_000 } } }
        async *stream() {
          modelRequests++
          const calls = scripted.shift()
          if (calls) {
            for (const [index, call] of calls.entries()) {
              yield { type: 'block-start', index, blockType: 'tool-call' }
              yield { type: 'block-end', index, block: { type: 'tool-call', id: `completion-${++toolId}`, name: call.name, arguments: JSON.stringify(call.args) } }
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else {
            if (reply === undefined) throw Object.assign(new Error('fixture completed response with no content'), { code: 'EMPTY_RESPONSE' })
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
      }
      ctx.llm.registerAdapter(['momo-image-completion'], new ChatFixture())
      const harness = await mountAgentLoopTestHarness(ctx)
      const sid = `completion-${mode}-${kind}`
      let imageRequests = 0
      const rt = {
        state: { agents: kind === 'agent' ? { fixture: { id: 'fixture', sessions: [sid] } } : {}, bots: kind === 'bot' ? { fixture: { id: 'fixture', sessionId: sid } } : {}, rooms: {} },
        ctx, load: async () => {}, save: async () => {}, readOnly: () => undefined,
        momoImageRequest: async action => action === 'image-models' ? { status: 'ready', models: [{ id: selection.model }] } : (++imageRequests, { data: PNG }),
      }
      install(rt, { env: { DS_BOT_APP: '1' } })
      await rt.imageGeneration.endpoint('set', { selection })
      const agent = await harness.create(sid, { provider: 'momo-image-completion', model: 'fixture' }, { cwd: home })
      const scenarios = ['parallel', 'serial', 'numbered-image-only', 'mixed', 'steered', 'sibling-finalization-failure', 'own-finalization-failure']
      if (mode === 'ptc') scenarios.push('outer-finalization-failure')
      for (const scenario of scenarios) {
        execution = ['serial', 'own-finalization-failure'].includes(scenario) ? 'serial' : 'parallel'
        rejectPrompt = scenario === 'sibling-finalization-failure' ? prompts[0] : scenario === 'own-finalization-failure' ? prompts[1] : undefined
        failProgram = scenario === 'outer-finalization-failure'
        boundaryAction = scenario === 'steered' ? running => running.steer(createUserMessage({
          content: [{ type: 'text', text: '请再解释一下两张图的区别。' }], source: { kind: 'user' },
        })) : undefined
        const imageCalls = prompts.map(prompt => ({ name: 'generate_image', args: { prompt } }))
        scripted = mode === 'ptc' ? [[{ name: 'run_code', args: { code: 'return await tools.generate_image({prompt: "fixture"});', description: 'Generate the requested images' } }]]
          : execution === 'serial' ? imageCalls.map(call => [call]) : [imageCalls]
        reply = scenario === 'mixed' ? 'Two advertising captions.' : scenario === 'steered' ? 'The cars have different colors.'
          : rejectPrompt || failProgram ? 'An image tool result failed final validation.' : undefined
        const before = agent.session.seq
        const beforeRequests = modelRequests
        const text = scenario === 'mixed'
          ? 'Generate two images of cars, images only, then write two advertising captions.'
          : scenario === 'numbered-image-only'
            ? '生成两张跑车图：第一张是红色玩具跑车在白色摄影棚里；第二张是蓝色玩具跑车在夜晚赛道上。只要两张独立图片，不要拼图。'
            : pureRequest
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await agent.whenIdle()
        const events = await agent.session.readEvents(before)
        const images = events.filter(event => event.data?.meta?.kind === 'momo-image-generation')
        assert.ok(images.length >= 1 && images.length <= 2)
        if (!rejectPrompt) assert.equal(images.length, 2)
        assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed', scenario)
        const dispatchSteps = mode === 'native' && execution === 'serial' ? 2 : 1
        assert.equal(modelRequests - beforeRequests, dispatchSteps + Number(reply !== undefined), scenario)
        const replies = events.filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content).filter(block => block.type === 'text')
        assert.equal(replies.some(block => block.text === 'Two advertising captions.'), scenario === 'mixed')
        assert.equal(replies.some(block => block.text === 'The cars have different colors.'), scenario === 'steered')
        if (!reply) assert.deepEqual(replies, [], scenario)
        if (rejectPrompt || failProgram) {
          assert.ok(events.some(event => ['tool/result', 'tool/ptc-dispatch'].includes(event.type) && (event.data.isError === true || event.data.message?.isError === true)))
          assert.ok(replies.some(block => block.text === 'An image tool result failed final validation.'))
        }
        for (const event of images) assert.ok((await ctx.attachments.readImage(event.data.meta.image)).data.length > 0)
      }
      assert.equal(imageRequests, scenarios.length * 2, 'no image is replayed by a model continuation')

      const requestCount = modelRequests
      const before = agent.session.seq
      const readEvents = agent.session.readEvents.bind(agent.session)
      const offCancel = ctx.on('llm/stream', (options, next) => {
        const currentInput = options.messages.findLastIndex(message => message.role === 'user' && message.source?.kind === 'user')
        if (options.sessionId === sid && currentInput >= 0 && options.messages.slice(currentInput + 1).some(message => message.role === 'tool'
          && message.content.some(block => block.type === 'text'
            && (block.text === 'Fixture image program finished.' || block.text.includes('was generated and is displayed'))))) {
          agent.session.readEvents = async (...args) => {
            const events = await readEvents(...args)
            if (events.some(event => event.seq >= before && event.data?.meta?.kind === 'momo-image-generation')) {
              agent.session.readEvents = readEvents
              agent.cancel({ kind: 'user' })
            }
            return events
          }
        }
        return next()
      }, { prepend: true })
      rejectPrompt = undefined
      failProgram = false
      boundaryAction = undefined
      execution = 'parallel'
      scripted = mode === 'ptc'
        ? [[{ name: 'run_code', args: { code: 'return await tools.generate_image({prompt: "fixture"});', description: 'Generate the requested images' } }]]
        : [prompts.map(prompt => ({ name: 'generate_image', args: { prompt } }))]
      reply = undefined
      agent.followup(createUserMessage({ content: [{ type: 'text', text: pureRequest }], source: { kind: 'user' } }))
      await agent.whenIdle()
      offCancel()
      const canceled = await readEvents(before)
      assert.equal(canceled.filter(event => event.data?.meta?.kind === 'momo-image-generation').length, 2)
      assert.equal(canceled.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'aborted')
      assert.equal(modelRequests - requestCount, 1)

      reply = 'Ordinary chat reply.'
      const nextSeq = agent.session.seq
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'How are you?' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      assert.equal(modelRequests - requestCount, 2)
      assert.equal((await readEvents(nextSeq)).findLast(event => event.type === 'assistant/message')?.data.message.content[0].text, reply)
    })
  }
}
