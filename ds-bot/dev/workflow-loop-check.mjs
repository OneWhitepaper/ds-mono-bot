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
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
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
    modelRequests.push({sessionId:sid,lastTool:textOf(lastTool(options)).slice(0,2000),tools:(options.tools??[]).map(one=>one.name),lastUser:textOf([...options.messages].reverse().find(message=>message.role==='user')).slice(0,400)})
    const plan=plans.get(sid)??[]
    const action=plan.shift()
    if (!action) { yield* nativeOutput('Fixture turn completed.'); return }
    const result=typeof action==='function'?await action(options):action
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
  ctx.llm.registerAdapter(['workflow-e2e-mock'],new MockAdapter())
  coordination.install(rt)
  adapterModule.install(rt)
  handoffs.install(rt)
  requests.install(rt)
  toolsModule.install(rt)
  store=stores.createWorkflowStore(home,rt.readOnly)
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
  workflows.install(rt)
  let lastText=new Map(),turns=new Map()
  ctx.on('session/event',(session,event)=>{
    history.push({sessionId:session.id,event:event.type,seq:event.seq,...event.type==='user/message'?{source:event.data.source}:{},...event.type==='tool/call'?{tool:event.data.name}:{}})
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
  assert.equal(fixPreview.source.turn,4)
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
  assert.equal(pathPreview.source.turn,6)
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
  const until=async predicate=>{const end=Date.now()+15000;while(Date.now()<end){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,20))}throw new Error('Timed out waiting for actual tracked teammate continuation')}
  await until(()=>store.list('runs').some(run=>run.workflowId===delegatedId&&run.status==='done'))
  await Promise.all([owner.whenIdle(),peer.whenIdle()])
  assert.match(await readFile(join(dirs.owner,'peer-report.txt'),'utf8'),/real peer report/)
  const realWork=rt.coordDb.listWorks({limit:100}).find(work=>work.botId==='peer'&&work.kind==='task')
  assert.equal(realWork.status,'done')
  assert.ok(history.some(one=>one.sessionId==='peer-session'&&one.event==='turn/end'))
  assert.ok(store.list('runs').find(run=>run.workflowId===delegatedId).receipts[0].requestId)
  results.push('Production delegate_work → SQLite openCall → actual scheduler/peer Agent → settled receipt delivery → automatic fixed-step continuation PASS')
  assert.equal(approvalCount,12)
  assert.ok(modelRequests.filter(one=>one.sessionId==='solo-session').every(one=>one.tools.includes('run_workflow')))
  const report={harness:'@deepseek-ai/dsh 0.2.3-alpha.4',results,approvalCount,modelRequests:modelRequests.length,runs:store.list('runs').map(run=>({title:run.title,status:run.status,turn:run.turn})),realDelegation:realWork.workRef,learningEvidence:{turn:fixPreview.source.turn,fragment:fixPreview.source.fragment,capturedPaths:fixPreview.workflow.steps.map(step=>step.path),learnedRevision:learned.revision},pathEvidence:{turn:pathPreview.source.turn,fragment:pathPreview.source.fragment,capturedPaths:pathPreview.workflow.steps.map(step=>step.path),learnedRevision:learnedPath.revision},warnings}
  if (reportPath) await writeFile(reportPath,JSON.stringify(report,null,2))
  console.log(JSON.stringify(report,null,2))
} catch(error) {
  failed=true
  if (reportPath) await writeFile(`${reportPath}.failure`,JSON.stringify({error:error.stack,results,warnings,modelRequests,runs:await rt.workflows?.endpoint('runs',{sessionId:'owner-session'},undefined,{localUI:true}),allRuns:store.list('runs'),history:history.slice(-65)},null,2))
  console.error(error.stack)
} finally {
  await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home,{recursive:true,force:true})
}
if(failed) process.exitCode=1
