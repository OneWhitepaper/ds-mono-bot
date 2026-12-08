// Optional integration check through public DSH AgentLoop and tool services.
// Run in ds-bot/: node --import ./test/harness-resolve.mjs dev/workflow-loop-check.mjs [report.json]
// Every write uses a disposable workspace; the mock adapter needs no model key.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as testkit from '@deepseek-ai/dsh-agent-loop-testkit'
import Approval from '@deepseek-ai/dsh-user-approval'
import Commands from '@deepseek-ai/dsh-commands'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import * as channel from '../src/host/channel.js'
import * as workflows from '../src/host/workflows/service.js'
import * as stores from '../src/host/workflows/store.js'
import * as toolsModule from '../src/host/tools.js'
import * as coordination from '../src/host/coordination-db.js'
import * as handoffs from '../src/host/handoffs.js'
import * as adapterModule from '../src/host/dsh-adapter.js'
import * as requests from '../src/host/requests.js'
const home = await mkdtemp(join(tmpdir(),'momo-workflow-real-chat-'))
const dirs = Object.fromEntries(await Promise.all(['owner','peer','solo'].map(async name => { const dir=join(home,name); await mkdir(dir); return [name,dir] })))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = join(home, 'dsh-test')
const reportPath = process.argv[2]
const ctx = new Context()
const history = []
const plans = new Map()
const modelRequests = []
const results = []
const warnings = []
let approvalCount=0
let modelFailure
const textOf = message => (message?.content??[]).map(block=>block.text??'').join('')
const lastTool = options => [...options.messages].reverse().find(message=>message.role==='tool')
const sourceMessage = text => createUserMessage({content:[{type:'text',text}],source:{kind:'user'}})
const nativeOutput = async function* (text) {
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}
const callOutput = async function* (name,args) {
  yield {type:'block-start',index:0,blockType:'tool-call'}
  yield {type:'block-end',index:0,block:{type:'tool-call',id:`call-${randomUUID()}`,name,arguments:JSON.stringify(args)}}
  yield {type:'finish',reason:{kind:'tool-calls'}}
}
class MockAdapter extends LlmAdapter {
  async resolveModel(provider,id) { return {provider,id,name:id,inputModalities:['text'],context:{contextWindow:100000}} }
  async *stream(options) {
    const sid=options.sessionId
    modelRequests.push({ sessionId: sid, tools: (options.tools ?? []).map(tool => tool.name) })
    const plan=plans.get(sid)??[]
    const action=plan.shift()
    if (!action) { yield* nativeOutput('Fixture turn completed.'); return }
    let result
    try { result = typeof action === 'function' ? await action(options) : action }
    catch (error) { modelFailure ??= error; throw error }
    if (result.tool) yield* callOutput(result.tool,result.args??{})
    else yield* nativeOutput(result.text??'Fixture complete.')
  }
}
class PublicSessionQuery extends SessionQueryEngine {
  async searchSessions() {return {items:[],hasMore:false}}
  async searchEvents() {throw new Error('Full-text search is unused in the real workflow loop fixture')}
}
const state={prefs:{},bots:{owner:{id:'owner',name:'Owner',sessionId:'owner-session',workDir:dirs.owner},peer:{id:'peer',name:'Peer',sessionId:'peer-session',workDir:dirs.peer}},agents:{solo:{id:'solo',name:'Standalone Agent',sessions:['solo-session']}},rooms:{},exchanges:[]}
const rt={ctx,home,state,config:{},teamTools:[],live:new Map(),chatOwners:new Map([['owner-session','owner'],['peer-session','peer']]),taskOwners:new Map(),groupOwners:new Map(),pastOwners:new Map(),load:async()=>{},save:async()=>{},readOnly:()=>undefined,warn:(...args)=>warnings.push(args.map(String).join(' ')),botOf:id=>state.bots[id],selfOf:sid=>sid==='owner-session'?'owner':sid==='peer-session'?'peer':undefined,chatOf:id=>state.bots[id]?.sessionId,isBotSession:sid=>['owner-session','peer-session'].includes(sid),isMain:()=>false,roomOf:()=>undefined,findBot:name=>Object.values(state.bots).find(bot=>bot.name===name||bot.id===name),roomsOf:()=>[],groupSessionsOf:()=>[],sessionFolder:session=>session.header.cwd,teamFolder:()=>home,onSaved:()=>()=>{},onSessionReleased:()=>()=>{},onAdopted:()=>()=>{},attachLong:async text=>({text,files:[]}),resolveAgent:async sid=>ctx.get('agents').get(sid),redactSecrets:text=>text}
let failed=false
let store
try {
  await testkit.mountAgentLoopTestDependencies(ctx,{workingDirectory:true,tools:{mode:'native'}})
  await ctx.plugin(PublicSessionQuery)
  rt.sessionEndpoint=async (action,body,signal)=>{
    assert.equal(action,'page')
    const cut=await ctx.sessionQuery.observeSession(body.sessionId,{signal,projectionMode:'none'})
    try {
      const cursor=body.throughSeq??cut.cursor
      const eligible=cut.events.filter(event=>event.seq<=cursor&&(body.beforeSeq===undefined||event.seq<body.beforeSeq))
      const page=eligible.slice(-100)
      return {cursor,records:page.map(event=>({type:'event',event})),hasMore:eligible.length>page.length}
    } finally {cut[Symbol.dispose]()}
  }
  await ctx.plugin(Approval)
  await ctx.plugin(Commands)
  await ctx.plugin(FsTools,{readImage:false})
  const windows = process.platform === 'win32'
  const shell = windows ? 'pwsh' : 'bash'
  const shellHost = windows ? await import('@deepseek-ai/dsh-pwsh-local') : await import('@deepseek-ai/dsh-bash-local')
  const shellTool = windows ? await import('@deepseek-ai/dsh-tool-pwsh') : await import('@deepseek-ai/dsh-tool-bash')
  ctx.provide('shellEnv', { collect: () => ({}) })
  await ctx.plugin(Subprocess)
  await ctx.plugin(shellHost.default, { cwd: home })
  await ctx.plugin(Jobs, { pumpPollMs: 10 })
  ctx.jobs.attachController('workflow-loop-check')
  await ctx.plugin(shellTool)
  ctx.llm.registerAdapter(['workflow-e2e-mock'],new MockAdapter())
  coordination.install(rt)
  adapterModule.install(rt)
  handoffs.install(rt)
  requests.install(rt)
  toolsModule.install(rt)
  store=stores.createWorkflowStore(home,rt.readOnly)
  workflows.install(rt)
  const routes = new Map()
  ctx.provide('connection', { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  channel.install({ ...rt, refresh: rt.load, phoneServe() {} })
  const localUI = async (sessionId, action, body = {}) => {
    const request = new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'workflow-' + action, payload: { sessionId, ...body } }),
    })
    const response = await routes.get('/api/bot').fetch(request)
    const result = await response.json()
    assert.equal(result.ok, true, result.error?.message)
    return result.value
  }
  let lastText=new Map(),turns=new Map()
  ctx.on('session/event',(session,event)=>{
    history.push({sessionId:session.id,event:event.type,seq:event.seq,...event.type==='user/message'?{source:event.data.source}:{},...event.type==='tool/call'?{tool:event.data.name}:{},...event.type==='job/registered'?{jobId:event.data.jobId,owner:event.data.owner}:{}})
    if(event.type==='turn/start') {turns.set(session.id,event.data.turn);lastText.delete(session.id);rt.live.set(session.id,{turn:event.data.turn,userInput:session.id!=='peer-session'});rt.notifyTurnLifecycle({type:'turn/started',sessionId:session.id,turn:event.data.turn})}
    if(event.type==='user/message') {const source=event.data.source;if(rt.live.has(session.id))rt.live.get(session.id).info=source;rt.notifyTurnLifecycle({type:'turn/user-message',sessionId:session.id,turn:turns.get(session.id),source})}
    if(event.type==='assistant/message') {const text=textOf(event.data.message);if(text)lastText.set(session.id,text)}
    if(event.type==='turn/end') {const kind=event.data.reason.kind;rt.notifyTurnLifecycle({type:kind==='yielded'?'turn/yielded':kind==='completed'?'turn/ended':'turn/failed',sessionId:session.id,turn:event.data.turn,reasonKind:kind,text:lastText.get(session.id)??''});rt.live.delete(session.id)}
  })
  ctx.on('tools/pre-execute',(exec,next)=>exec.name==='write'?{kind:'ask',reason:'Isolated fixture write approval'}:next())
  ctx.on('approval/request',()=>{approvalCount++;return 'allowed-once'})
  const harness=await testkit.mountAgentLoopTestHarness(ctx)
  const solo=await harness.create(SessionId('solo-session'),{provider:'workflow-e2e-mock',model:'solo'}, {cwd:dirs.solo})
  const owner=await harness.create(SessionId('owner-session'),{provider:'workflow-e2e-mock',model:'owner'}, {cwd:dirs.owner})
  const peer=await harness.create(SessionId('peer-session'),{provider:'workflow-e2e-mock',model:'peer'}, {cwd:dirs.peer})
  const until = async (predicate, description) => {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('Timed out waiting for ' + description)
  }
  const scriptEvidence = []
  const scriptSource = [
    'await step.file("started", {path: "script-started.txt", content: args.topic});',
    'const response = await ask.ai("draft", {prompt: "Draft a note about " + args.topic});',
    'await step.file("save", {path: "script-note.txt", content: response});',
    'return response;',
  ].join('\n')
  assert.deepEqual(store.list('items'), [])
  for (const [actor, agent, dir] of [['Agent', solo, dirs.solo], ['Bot', owner, dirs.owner]]) {
    const topic = actor + ' weekly update'
    const expected = 'Drafted ' + topic
    const sessionId = agent.session.id
    const ui = (action, body) => localUI(sessionId, action, body)
    const title = actor + ' weekly note'
    assert.deepEqual((await ui('list')).items, [])
    let proposal
    plans.set(sessionId, [
      options => {
        assert.ok(options.tools.some(tool => tool.name === 'propose_workflow'), 'An empty catalog must expose propose_workflow')
        assert.ok(!options.tools.some(tool => tool.name === 'run_workflow'))
        return { tool: 'propose_workflow', args: { title, summary: 'Draft and save a weekly note', source: scriptSource, args: { topic: { default: 'default topic' } } } }
      },
      options => {
        proposal = JSON.parse(textOf(lastTool(options)))
        assert.equal(proposal.workflow.source, scriptSource)
        return { text: 'Review the proposed weekly note in the workflow library.' }
      },
    ])
    agent.followup(sourceMessage('Create a reusable workflow that drafts and saves my weekly note.'))
    await agent.whenIdle()
    if (modelFailure) throw modelFailure
    assert.ok(proposal?.draftId, 'The AgentLoop proposal must produce a reviewable draft')
    assert.deepEqual((await ui('list')).items, [])
    const activity = await ui('runs')
    assert.deepEqual(activity.runs, [])
    await assert.rejects(readFile(join(dir, 'script-started.txt')), { code: 'ENOENT' })
    const [draft] = activity.drafts
    assert.equal(draft.draftId, proposal.draftId)
    assert.equal(draft.digest, proposal.digest)
    assert.equal(draft.workflow.source, scriptSource)
    const item = await ui('script-save', { draftId: draft.draftId, digest: draft.digest, title: draft.title })
    assert.deepEqual((await ui('runs')).drafts, [])
    const approvalsBefore = approvalCount
    let runId
    plans.set(sessionId, [
      options => {
        assert.ok(options.tools.some(tool => tool.name === 'list_workflows'))
        return { tool: 'list_workflows' }
      },
      options => {
        const catalog = JSON.parse(textOf(lastTool(options)))
        assert.deepEqual(catalog.items.map(entry => entry.id), [item.id])
        return { tool: 'read_workflow', args: { name: title } }
      },
      options => {
        const read = JSON.parse(textOf(lastTool(options)))
        assert.equal(read.workflow.source, scriptSource)
        return { tool: 'run_workflow', args: { id: read.id, revision: read.revision, args: { topic } } }
      },
      async options => {
        const handback = textOf(lastTool(options))
        assert.ok(handback.includes('Draft a note about ' + topic))
        const resume = /resume "([^"]+)"/.exec(handback)?.[1]
        assert.ok(resume)
        const [waiting] = (await ui('runs')).runs
        assert.equal(waiting.status, 'waiting')
        assert.equal(waiting.requiresInput.type, 'ai_step')
        runId = waiting.id
        assert.equal(await readFile(join(dir, 'script-started.txt'), 'utf8'), topic)
        await assert.rejects(readFile(join(dir, 'script-note.txt')), { code: 'ENOENT' })
        return { tool: 'run_workflow', args: { resume, response: expected } }
      },
      options => {
        assert.ok(textOf(lastTool(options)).includes(expected))
        return { text: 'Saved the weekly note.' }
      },
    ])
    if (actor === 'Bot') {
      const commands = ctx.get('commands')
      await until(() => commands.find(agent, 'workflow')?.definitionId === 'ds-bot:workflow', 'the saved workflow command')
      const command = await commands.execute(agent, '/workflow ' + item.id + ' ' + JSON.stringify({ topic }), [], new AbortController().signal)
      assert.equal(command.result.kind, 'success')
    } else {
      agent.followup(sourceMessage('Run my saved weekly note with topic ' + topic + '.'))
    }
    await agent.whenIdle()
    if (modelFailure) throw modelFailure
    const run = await ui('run-status', { runId })
    assert.equal(run.status, 'done')
    assert.ok(run.steps.every(step => step.state === 'done'), 'Completed script effects must be settled in the local activity view')
    assert.equal(run.output, expected)
    assert.equal(await readFile(join(dir, 'script-note.txt'), 'utf8'), expected)
    assert.equal(approvalCount - approvalsBefore, 2, 'Each real filesystem write must obtain approval exactly once')
    scriptEvidence.push({ actor, invocation: actor === 'Bot' ? '/workflow' : 'chat', confirmation: 'POST /api/bot workflow-script-save', title, revision: item.revision, emptyCatalog: true, confirmationDigest: draft.digest, waiting: 'ai_step', status: run.status, output: run.output, writeApprovals: approvalCount - approvalsBefore })
    results.push(actor + ': empty catalog → model proposal → local review/save → discovery/read/run → approved file write → AI pause/resume → exact approved output PASS')
  }
  const legacyRequestsStart = modelRequests.length
  const base={version:1,summary:'Draft and save the current report',args:{topic:{default:'saved default'}},steps:[{id:'draft',kind:'ai',deterministic:false,label:'Draft report',prompt:'Write a fresh report about {topic}.'},{id:'save',kind:'file',label:'Save report',path:'report.txt',content:{$step:'draft'}}]}
  const items={}
  for (const [kind,ownerKey,sessionId,botId] of [['agent','agent:solo','solo-session',undefined],['bot','bot:owner','owner-session','owner']]) {
    const id=randomUUID(); items[kind]=id
    store.write('items',{version:1,id,revision:1,title:`${kind} report`,workflow:base,source:{sessionId,kind,ownerKey,botId,private:false,scopeKey:'captured-fixture'},status:'active',shared:false,createdAt:Date.now(),updatedAt:Date.now()},{create:true})
  }
  const delegatedId=randomUUID();items.delegated=delegatedId
  store.write('items',{version:1,id:delegatedId,revision:1,title:'Peer report',workflow:{version:1,summary:'Collect a genuine teammate report',args:{},steps:[{id:'peer',kind:'delegate',label:'Peer report',tasks:[{bot:{id:'peer',name:'Peer'},message:'Return the literal real peer report.'}]},{id:'save',kind:'file',label:'Save peer report',path:'peer-report.txt',content:{$step:'peer',path:'text'}}]},source:{sessionId:'owner-session',kind:'bot',botId:'owner',ownerKey:'bot:owner',private:false},status:'active',shared:false,createdAt:Date.now(),updatedAt:Date.now()},{create:true})
  const failureId=randomUUID();items.failure=failureId
  store.write('items',{version:1,id:failureId,revision:1,title:'Report with required setup',workflow:{version:1,summary:'Read required setup and produce a report',args:{},steps:[{id:'read_setup',kind:'app',label:'Read setup',app:'momo-harness',tool:'read',args:{file_path:'required.txt'}},{id:'finish',kind:'file',label:'Save completed report',path:'fixed-report.txt',content:'Report completed after reading setup'}]},source:{sessionId:'solo-session',kind:'agent',ownerKey:'agent:solo',private:false},status:'active',shared:false,createdAt:Date.now(),updatedAt:Date.now()},{create:true})
  const missingCaseId=randomUUID();items.missingCase=missingCaseId
  store.write('items',{version:1,id:missingCaseId,revision:1,title:'Report with a new path',workflow:{version:1,summary:'Choose the correct report path',args:{},steps:[{id:'choose',kind:'decide',label:'Choose report',prompt:'Which report path does the request need?',cases:['known','new']},{id:'known',kind:'file',label:'Known report',path:'known-path.txt',content:'Known path',when:{$step:'choose',path:'case',op:'eq',value:'known'}},{id:'finish',kind:'file',label:'Finish report path',path:'path-end.txt',content:'Report path completed'}]},source:{sessionId:'solo-session',kind:'agent',ownerKey:'agent:solo',private:false},status:'active',shared:false,createdAt:Date.now(),updatedAt:Date.now()},{create:true})
  const runPlan=(id,revision,topic)=>[
    options=>{assert.ok(options.tools.some(tool=>tool.name==='list_workflows'),'workflow discovery tool visible');return{tool:'list_workflows'}},
    options=>{const value=JSON.parse(textOf(lastTool(options)));assert.ok(value.items.some(item=>item.id===id));return{tool:'read_workflow',args:{id}}},
    options=>{const value=JSON.parse(textOf(lastTool(options)));assert.equal(value.revision,revision);return{tool:'run_workflow',args:{id,revision,args:{topic}}}},
    options=>{const returned=textOf(lastTool(options));assert.match(returned,/Write a fresh report/);const token=/resume "([^"]+)"/.exec(returned)?.[1];assert.ok(token);return{tool:'run_workflow',args:{resume:token,response:`Fresh report about ${topic}`}}},
    {text:'Report completed.'},
  ]
  plans.set(solo.session.id,runPlan(items.agent,1,'current user task'))
  solo.followup(sourceMessage('Use the saved agent report for current user task.'))
  await solo.whenIdle()
  assert.equal(await readFile(join(dirs.solo,'report.txt'),'utf8'),'Fresh report about current user task')
  results.push('Standalone Agent: visible discovery → read → run → AI handback → one-use resume → actual approved filesystem write PASS')
  plans.set(solo.session.id,[{tool:'read_workflow',args:{id:items.agent}},options=>{const value=JSON.parse(textOf(lastTool(options)));return{tool:'workflow_edit',args:{id:items.agent,revision:value.revision,sha256:value.sha256,action:'set_when',step:'save',when:null}}},options=>{const edited=JSON.parse(textOf(lastTool(options)));assert.equal(edited.revision,2);return{tool:'workflow_edit',args:{id:items.agent,action:'undo',undo:edited.undo.token}}},{text:'Edit undone.'}])
  solo.followup(sourceMessage('Remove the condition from Save report, then undo that edit.'))
  await solo.whenIdle()
  assert.equal(store.read('items',items.agent).revision,3)
  assert.deepEqual(store.read('items',items.agent).workflow,base)
  results.push('Actual workflow_edit tool → revision/hash checked edit → actual workflow_edit Undo PASS')
  plans.set(solo.session.id,runPlan(items.agent,3,'slash task'))
  const command=ctx.get('commands').find(solo,'workflow')
  assert.equal(command.definitionId,'ds-bot:workflow')
  const executed=await ctx.get('commands').execute(solo,`/workflow ${items.agent} {"topic":"slash task"}`,[],new AbortController().signal)
  assert.equal(executed.result.kind,'success')
  await solo.whenIdle()
  assert.equal(await readFile(join(dirs.solo,'report.txt'),'utf8'),'Fresh report about slash task')
  results.push('Public DSH /workflow registration and command execution → model tools → actual write PASS')
  plans.set(owner.session.id,runPlan(items.bot,1,'Bot task'))
  owner.followup(sourceMessage('Run the saved Bot report for Bot task.'))
  await owner.whenIdle()
  assert.equal(await readFile(join(dirs.owner,'report.txt'),'utf8'),'Fresh report about Bot task')
  results.push('Bot chat shares the same workflow discovery/run/AI/resume path PASS')
  let failedRun
  let correctionToken
  plans.set(solo.session.id,[
    {tool:'read_workflow',args:{id:failureId}},
    {tool:'run_workflow',args:{id:failureId,revision:1}},
    options=>{
      const text=textOf(lastTool(options))
      assert.match(text,/workflow stopped/i)
      correctionToken=/resume "([^"]+)"/.exec(text)?.[1]
      assert.ok(correctionToken)
      failedRun=store.list('runs').find(run=>run.workflowId===failureId)
      assert.equal(failedRun.status,'needs_verification')
      return {tool:'write',args:{file_path:'required.txt',content:'Actual same-turn correction setup'}}
    },
    ()=>({tool:'run_workflow',args:{resume:correctionToken,verified:true,action:'retry'}}),
    {text:'Corrected the setup and completed the report.'},
  ])
  solo.followup(sourceMessage('Run Report with required setup. If its setup file is absent, create it and retry after verifying the missing read did not change a file.'))
  await solo.whenIdle()
  assert.equal(store.read('runs',failedRun.id).status,'done')
  assert.equal(await readFile(join(dirs.solo,'fixed-report.txt'),'utf8'),'Report completed after reading setup')
  const api=(action,body)=>rt.workflows.endpoint(action,{sessionId:solo.session.id,...body},undefined,{localUI:true})
  const fixPreview=await api('fix-preview',{id:failureId,revision:1,runId:failedRun.id})
  assert.equal(fixPreview.source.turn,failedRun.turn)
  assert.ok(fixPreview.source.fragment.fromSeq<fixPreview.source.fragment.toSeq)
  assert.deepEqual(fixPreview.workflow.steps.map(step=>step.path),['required.txt'])
  const learned=await api('keep-fix',{id:failureId,revision:1,runId:failedRun.id,draftId:fixPreview.draftId})
  assert.deepEqual(learned.workflow.steps.map(step=>step.kind),['file','app','file'])
  assert.equal(store.read('items',failureId).learningHistory.at(-1).runId,failedRun.id)
  await rm(join(dirs.solo,'required.txt'))
  await rm(join(dirs.solo,'fixed-report.txt'))
  plans.set(solo.session.id,[{tool:'read_workflow',args:{id:failureId}},{tool:'run_workflow',args:{id:failureId,revision:learned.revision}},{text:'The learned setup replay completed.'}])
  solo.followup(sourceMessage('Run Report with required setup again, including its saved correction.'))
  await solo.whenIdle()
  assert.equal(await readFile(join(dirs.solo,'required.txt'),'utf8'),'Actual same-turn correction setup')
  assert.equal(await readFile(join(dirs.solo,'fixed-report.txt'),'utf8'),'Report completed after reading setup')
  assert.equal(store.list('runs').filter(run=>run.workflowId===failureId).length,2)
  assert.ok(store.list('runs').filter(run=>run.workflowId===failureId).every(run=>run.status==='done'))
  results.push('Actual AgentLoop same-turn failed read → actual write correction → verified retry → completed turn → public SessionQuery capture → fix preview/apply → fresh replay of saved fix PASS')
  let missingRun
  let missingToken
  plans.set(solo.session.id,[
    {tool:'read_workflow',args:{id:missingCaseId}},
    {tool:'run_workflow',args:{id:missingCaseId,revision:1}},
    options=>{
      const text=textOf(lastTool(options))
      const token=/resume "([^"]+)"/.exec(text)?.[1]
      assert.ok(token)
      return {tool:'run_workflow',args:{resume:token,response:'new'}}
    },
    options=>{
      const text=textOf(lastTool(options))
      assert.match(text,/no saved steps yet/)
      missingToken=/resume "([^"]+)"/.exec(text)?.[1]
      assert.ok(missingToken)
      missingRun=store.list('runs').find(run=>run.workflowId===missingCaseId)
      assert.equal(missingRun.state.waiting.type,'missing_case')
      return {tool:'write',args:{file_path:'new-path.txt',content:'Actual same-turn new report path'}}
    },
    ()=>({tool:'run_workflow',args:{resume:missingToken,response:'Created the new report path.'}}),
    {text:'Created the missing report path and completed the workflow.'},
  ])
  solo.followup(sourceMessage('Run Report with a new path using the new case. Create its missing report path when needed, then continue.'))
  await solo.whenIdle()
  assert.equal(store.read('runs',missingRun.id).status,'done')
  assert.equal(await readFile(join(dirs.solo,'new-path.txt'),'utf8'),'Actual same-turn new report path')
  assert.equal(await readFile(join(dirs.solo,'path-end.txt'),'utf8'),'Report path completed')
  const pathPreview=await api('path-preview',{id:missingCaseId,revision:1,runId:missingRun.id})
  assert.equal(pathPreview.source.turn,missingRun.turn)
  assert.ok(pathPreview.source.fragment.fromSeq<pathPreview.source.fragment.toSeq)
  assert.deepEqual(pathPreview.workflow.steps.map(step=>step.path),['new-path.txt'])
  const learnedPath=await api('add-path',{id:missingCaseId,revision:1,runId:missingRun.id,draftId:pathPreview.draftId})
  const added=learnedPath.workflow.steps.find(step=>step.path==='new-path.txt')
  assert.deepEqual(added.when,{$step:'choose',path:'case',op:'eq',value:'new'})
  await rm(join(dirs.solo,'new-path.txt'))
  await rm(join(dirs.solo,'path-end.txt'))
  plans.set(solo.session.id,[
    {tool:'read_workflow',args:{id:missingCaseId}},
    {tool:'run_workflow',args:{id:missingCaseId,revision:learnedPath.revision}},
    options=>{
      const token=/resume "([^"]+)"/.exec(textOf(lastTool(options)))?.[1]
      assert.ok(token)
      return {tool:'run_workflow',args:{resume:token,response:'new'}}
    },
    {text:'Replayed the saved new report path.'},
  ])
  solo.followup(sourceMessage('Run Report with a new path again using its saved new case.'))
  await solo.whenIdle()
  assert.equal(await readFile(join(dirs.solo,'new-path.txt'),'utf8'),'Actual same-turn new report path')
  assert.equal(await readFile(join(dirs.solo,'path-end.txt'),'utf8'),'Report path completed')
  assert.equal(store.list('runs').filter(run=>run.workflowId===missingCaseId).length,2)
  assert.ok(store.list('runs').filter(run=>run.workflowId===missingCaseId).every(run=>run.status==='done'))
  results.push('Actual AgentLoop missing_case → same-turn actual write → resume → completed turn → public capture → path preview/apply → new-case replay restores exact file content PASS')
  plans.set(peer.session.id,[{text:'real peer report'}])
  plans.set(owner.session.id,[{tool:'read_workflow',args:{id:delegatedId}},{tool:'run_workflow',args:{id:delegatedId,revision:1}},{text:'Waiting for the tracked peer report.'}])
  owner.followup(sourceMessage('Run Peer report and save the teammate result.'))
  await until(()=>store.list('runs').some(run=>run.workflowId===delegatedId&&run.status==='done'), 'tracked teammate continuation')
  await Promise.all([owner.whenIdle(),peer.whenIdle()])
  assert.match(await readFile(join(dirs.owner,'peer-report.txt'),'utf8'),/real peer report/)
  const realWork=rt.coordDb.listWorks({limit:100}).find(work=>work.botId==='peer'&&work.kind==='task')
  assert.equal(realWork.status,'done')
  assert.ok(history.some(one=>one.sessionId==='peer-session'&&one.event==='turn/end'))
  assert.ok(store.list('runs').find(run=>run.workflowId===delegatedId).receipts[0].requestId)
  results.push('Production delegate_work → SQLite openCall → actual scheduler/peer Agent → settled receipt delivery → automatic fixed-step continuation PASS')
  const jobTopic = 'Agent weekly update'
  const commandText = windows
    ? 'Start-Sleep -Milliseconds 250; [Console]::Write((Get-Content -Raw -LiteralPath script-started.txt))'
    : 'sleep 0.25 && cat script-started.txt'
  const jobSource = [
    'const job = await local.job("generate", ' + JSON.stringify({ shell, command: commandText }) + ');',
    'await step.file("save", {path: "job-note.txt", content: job.stdout});',
    'return job;',
  ].join('\n')
  const jobDraft = await localUI(solo.session.id, 'script-preview', { title: 'Local job note', summary: 'Save local job output', source: jobSource, args: {} })
  const jobItem = await localUI(solo.session.id, 'script-save', { draftId: jobDraft.draftId, digest: jobDraft.digest, title: jobDraft.title })
  plans.set(solo.session.id, [
    { tool: 'read_workflow', args: { id: jobItem.id } },
    options => {
      const read = JSON.parse(textOf(lastTool(options)))
      return { tool: 'run_workflow', args: { id: read.id, revision: read.revision } }
    },
    options => {
      const handback = textOf(lastTool(options))
      assert.match(handback, /End your turn.*local task/)
      assert.doesNotMatch(handback, /resume "/)
      return { text: 'The local note job was started.' }
    },
  ])
  solo.followup(sourceMessage('Run the saved local job note workflow.'))
  await solo.whenIdle()
  let jobRun
  await until(() => {
    jobRun = store.list('runs').find(run => run.workflowId === jobItem.id)
    if (['failed', 'cancelled', 'needs_verification'].includes(jobRun?.status)) throw new Error('The local job workflow stopped: ' + jobRun.error?.message)
    return jobRun?.status === 'done'
  }, 'a real background shell job to continue its workflow')
  await solo.whenIdle()
  assert.equal(jobRun.output.exitCode, 0)
  assert.equal(jobRun.output.stdout, jobTopic)
  assert.equal(await readFile(join(dirs.solo, 'job-note.txt'), 'utf8'), jobTopic)
  const registrations = history.filter(event => event.sessionId === solo.session.id && event.event === 'job/registered')
  assert.equal(registrations.length, 1, 'The shell job must be launched exactly once')
  assert.equal(registrations[0].jobId, jobRun.output.jobId)
  assert.equal(registrations[0].owner, solo.session.id)
  const jobEvidence = { shell, registrations: registrations.length, exitCode: jobRun.output.exitCode, stdout: jobRun.output.stdout, status: jobRun.status }
  results.push('Top-level Agent: local background shell job → actual job registration → automatic continuation → exact approved file output PASS')
  const gateCommand = windows
    ? 'for ($i=0; $i -lt 400; $i++) { if (Test-Path -LiteralPath race-release.txt) { [Console]::Write("late job result"); exit 0 }; Start-Sleep -Milliseconds 50 }; exit 9'
    : 'for ((i=0; i<400; i++)); do if [[ -f race-release.txt ]]; then printf "late job result"; exit 0; fi; sleep 0.05; done; exit 9'
  const raceSource = [
    'return await Promise.race([',
    '  local.job("slow", ' + JSON.stringify({ shell, command: gateCommand }) + '),',
    '  step.file("first", {path:"race-winner.txt", content:"fast action"}).then(() => "file won")',
    ']);',
  ].join('\n')
  const raceDraft = await localUI(solo.session.id, 'script-preview', { title: 'Race local actions', summary: 'Keep the winning result and settle the remaining job', source: raceSource, args: {} })
  const raceItem = await localUI(solo.session.id, 'script-save', { draftId: raceDraft.draftId, digest: raceDraft.digest, title: raceDraft.title })
  plans.set(solo.session.id, [
    { tool: 'read_workflow', args: { id: raceItem.id } },
    options => {
      const read = JSON.parse(textOf(lastTool(options)))
      return { tool: 'run_workflow', args: { id: read.id, revision: read.revision } }
    },
    { text: 'The workflow finished its first action.' },
  ])
  solo.followup(sourceMessage('Run the workflow that races local actions.'))
  await solo.whenIdle()
  if (modelFailure) throw modelFailure
  const winner = store.list('runs').find(run => run.workflowId === raceItem.id)
  assert.equal(winner?.status, 'done', winner?.error?.message)
  assert.equal(winner.output, 'file won')
  assert.equal(winner.cleanupPending, true)
  assert.equal(await readFile(join(dirs.solo, 'race-winner.txt'), 'utf8'), 'fast action')
  const [jobSlot] = Object.keys(winner.jobSlots)
  const raceJobId = winner.jobSlots[jobSlot]
  assert.ok(raceJobId)
  assert.equal(history.filter(event => event.sessionId === solo.session.id && event.event === 'job/registered' && event.jobId === raceJobId).length, 1)
  await writeFile(join(dirs.solo, 'race-release.txt'), 'finish job')
  await until(() => store.read('runs', winner.id).cleanupPending === false, 'the losing shell job to settle')
  const completed = await localUI(solo.session.id, 'run-status', { runId: winner.id })
  assert.equal(completed.status, 'done')
  assert.equal(completed.output, winner.output)
  const jobRow = completed.steps.find(row => row.kind === 'local.job')
  assert.equal(jobRow.state, 'done')
  const journal = store.scripts.inspect(winner.id).entries
  const settled = journal.filter(entry => entry.event === 'result' && entry.slot === jobSlot)
  assert.equal(settled.length, 1)
  assert.equal(settled[0].ok, true)
  assert.deepEqual(settled[0].value, { jobId: raceJobId, exitCode: 0, stdout: 'late job result', stderr: '' })
  const raceEvidence = { winner: completed.output, jobOutput: settled[0].value.stdout, journalResults: settled.length, cleanupPendingBefore: winner.cleanupPending, cleanupPendingAfter: completed.cleanupPending }
  results.push('Top-level Agent: Promise.race file wins → live background job remains tracked → late success journaled once → original output preserved PASS')
  assert.equal(approvalCount,18)
  assert.ok(modelRequests.slice(legacyRequestsStart).filter(one=>one.sessionId==='solo-session').every(one=>one.tools.includes('run_workflow')))
  const report={harness:'@deepseek-ai/dsh 0.2.3-alpha.4',results,scriptEvidence,jobEvidence,raceEvidence,approvalCount,modelRequests:modelRequests.length,runs:store.list('runs').map(run=>({title:run.title,status:run.status,turn:run.turn})),realDelegation:realWork.workRef,learningEvidence:{turn:fixPreview.source.turn,fragment:fixPreview.source.fragment,capturedPaths:fixPreview.workflow.steps.map(step=>step.path),learnedRevision:learned.revision},pathEvidence:{turn:pathPreview.source.turn,fragment:pathPreview.source.fragment,capturedPaths:pathPreview.workflow.steps.map(step=>step.path),learnedRevision:learnedPath.revision},warnings}
  if (reportPath) await writeFile(reportPath,JSON.stringify(report,null,2))
  console.log(JSON.stringify(report,null,2))
} catch(error) {
  failed=true
  const failure = modelFailure ?? error
  if (reportPath) await writeFile(reportPath + '.failure',JSON.stringify({error:failure.stack,results,warnings,modelRequests:modelRequests.length,events:history.slice(-65).map(({sessionId,event,seq,tool}) => ({sessionId,event,seq,tool}))},null,2))
  console.error(failure.stack)
} finally {
  await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home,{recursive:true,force:true})
}
if(failed) process.exitCode=1
