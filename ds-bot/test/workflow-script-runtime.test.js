import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

async function run(options) {
  const runtime = await import("../src/host/workflows/script-runtime.js").catch(error => {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return {};
  });
  assert.equal(typeof runtime.runScript, "function", "the local workflow runtime is installed");
  return runtime.runScript(options);
}

function recording(execute) {
  const journal = [];
  let completion = 0;
  const invoke = async (request, signal) => {
    const entry = { ...request };
    journal.push(entry);
    const result = await execute(request, signal);
    Object.assign(entry, result, result.waiting ? {} : { completion: ++completion });
    return entry;
  };
  return { journal, invoke };
}

test("loops, catchable tool failures and subsequent work use stable slots", async () => {
  const host = recording(async ({step,input}) => step === "check" ? {ok:false,error:"empty"} : {ok:true,value:input.path});
  const result = await run({args:{paths:["a","b"]},invoke:host.invoke,source:`
    const paths = [];
    for (const path of args.paths) paths.push(await step.file("read", {path}));
    try { await step.app("check", {app:"a", tool:"b"}) } catch (err) { return paths; }
  `});
  assert.equal(result.status, "done", JSON.stringify(result.error));
  assert.deepEqual(result.output, ["a","b"]);
  assert.deepEqual(host.journal.map(e=>e.slot), ["read#1","read#2","check#1"]);
  assert.equal(result.metrics.calls, 3);
});

test("safe suspension waits for in-flight effects and preserves parallel asks on a fresh worker", async () => {
  const host = recording(async ({kind,input}) => {
    if (kind === "step.file") { await delay(25); return {ok:true,value:input.path}; }
    return {waiting:true,request:input};
  });
  const source = `const [path,a,b] = await Promise.all([
    step.file("note", {path:"one"}), ask.ai("judge",{prompt:"first"}), ask.ai("judge",{prompt:"second"})
  ]); return [path,a,b];`;
  const first = await run({source,invoke:host.invoke});
  assert.equal(first.status, "waiting", JSON.stringify(first.error));
  assert.deepEqual(first.waiting.map(w=>w.slot),["judge#1","judge#2"]);
  assert.ok(first.snapshot instanceof Uint8Array);
  assert.equal(host.journal[0].value,"one");
  const common={source,journal:host.journal,invoke:() => assert.fail("repeated effect")};
  const next = await run({...common,snapshot:first.snapshot,answers:{"judge#2":"B"},metrics:first.metrics});
  assert.equal(next.status,"waiting",JSON.stringify(next.error));
  assert.deepEqual(next.waiting.map(w=>w.slot),["judge#1"]);
  const last=await run({...common,snapshot:next.snapshot,metrics:next.metrics,answers:{"judge#1":"A"}});
  assert.deepEqual(last.output,["one","A","B"],JSON.stringify(last.error));
  assert.equal(last.metrics.calls,3);
});

test("a journal replay releases concurrent effects in recorded completion order",async()=>{
  const host=recording(async({step})=>{
    if (step==="slow") await delay(30);
    return {ok:true,value:step};
  });
  const source=`const order=[];
    const a=step.shell("slow",{command:"slow"}).then(x=>order.push(x));
    const b=step.browser("fast",{url:"https://example.org"}).then(x=>order.push(x));
    await Promise.all([a,b]); return order;`;
  const first=await run({source,invoke:host.invoke});
  assert.deepEqual(first.output,["fast","slow"]);
  const second=await run({source,journal:host.journal,invoke:()=>assert.fail("duplicated effect"),metrics:first.metrics});
  assert.deepEqual(second.output,first.output,JSON.stringify(second.error));
  assert.ok(second.metrics.replayMs>0);
});

test("unknown intents, changed arguments and unused journal tails stop outside script catch",async()=>{
  const host=recording(async()=>({ok:true,value:1}));
  const source='try { await step.file("write",{path:args.path}) } catch (err) {} return 2';
  await run({source,args:{path:"a"},invoke:host.invoke});
  for(const [journal,code,args,kind] of [
    [host.journal,source,{path:"b"},"ReplayDiverged"],
    [host.journal,"return 2",{},"ReplayDiverged"],
    [host.journal.map(({ok,value,...entry})=>entry),source,{path:"a"},"NeedsVerification"]
  ]) {
    const result=await run({source:code,args,journal,invoke:()=>assert.fail("dispatched an unverified call")});
    assert.equal(result.error?.kind,kind);
  }
});

test("a local job starts once and resumes from its recorded result",async()=>{
  const host=recording(async()=>({waiting:true,request:{jobId:"job-1"}}));
  const source='return await local.job("export",{command:"export"})';
  const first=await run({source,invoke:host.invoke});
  assert.equal(first.waiting[0].request.jobId,"job-1");
  Object.assign(host.journal[0],{waiting:false,ok:true,value:"file",completion:1});
  const last=await run({source,journal:host.journal,snapshot:first.snapshot,invoke:()=>assert.fail("restarted job")});
  assert.equal(last.output,"file");
});

test("a promoted shell job restores its wait and delivers its committed outcome without restarting", async () => {
  const source = 'try { return await step.shell("export", {command:"export"}) } catch (err) { return "failed export" }';
  const request = { jobId: "promoted-1" };
  const host = recording(async () => ({waiting:true, request}));
  const first = await run({source, invoke:host.invoke});
  assert.equal(first.status, "waiting", JSON.stringify(first.error));
  assert.ok(first.snapshot instanceof Uint8Array);
  assert.equal(host.journal.length, 1);
  const entry = host.journal[0];
  assert.deepEqual(first.waiting, [{
    slot:"export#1", step:"export", order:1, asked:entry.asked, kind:"step.shell", type:"job", request,
  }]);

  for (const snapshot of [first.snapshot, undefined]) {
    const common = {source, snapshot, metrics:first.metrics, limits:{maxCalls:1}, invoke:() => assert.fail("restarted shell job")};
    const pending = await run({...common, journal:[entry]});
    assert.equal(pending.status, "waiting", JSON.stringify(pending.error));
    assert.deepEqual(pending.waiting, first.waiting);
    for (const [outcome, expected] of [
      [{ok:true, value:{exitCode:0, output:"exported"}}, {exitCode:0, output:"exported"}],
      [{ok:false, error:"exit code 1"}, "failed export"],
    ]) {
      const journal = [{...entry, waiting:false, completion:1, ...outcome}];
      const last = await run({...common, journal});
      assert.equal(last.status, "done", JSON.stringify(last.error));
      assert.deepEqual(last.output, expected);
      assert.equal(last.metrics.calls, 1);
    }
  }
});

test("shell protocol failures and host exceptions stop the script before its next call", async () => {
  const source = 'try { await step.shell("first", {command:"first"}) } catch (e) {} return await step.file("next", {})';
  for (const [result, kind] of [
    [() => ({ok:false}), "HostProtocolError"],
    [() => { throw Object.assign(new Error("access revoked"), {kind:"PermissionDenied"}); }, "PermissionDenied"],
  ]) {
    const host = recording(result);
    const outcome = await run({source, invoke:host.invoke});
    assert.equal(outcome.error?.kind, kind);
    assert.deepEqual(host.journal.map(entry => entry.slot), ["first#1"]);
  }
});

test("host denial cannot be caught to dispatch later work",async()=>{
  const seen=[];
  const result=await run({source:'try { await step.file("first",{path:"a"}) } catch(e) {} return await step.file("second",{path:"b"})',
    invoke:({slot})=>{seen.push(slot); throw Object.assign(new Error("folder access revoked"),{kind:"PermissionDenied"});}});
  assert.deepEqual(seen,["first#1"]);
  assert.equal(result.error.kind,"PermissionDenied");
});

test("unmanaged clocks, entropy, binary allocations, remote tools and Node globals cannot dispatch", async()=>{
  for(const action of [
    'const m=Math; m["rand"+"om"]()', 'const c=crypto; c["randomUUID"]()', 'const d=Date; d["now"]()', 'new Date()',
    'new ArrayBuffer(2147483647)', 'process.cwd()', 'await vm.job("x",{command:"x"})','await step.shell("remote",{where:"vm",command:"x"})'
  ]){
    const result=await run({source:action+'; return await step.file("later",{path:"a"})',invoke:()=>assert.fail("unexpected host access")});
    assert.equal(result.status,"failed",action);
  }
  assert.equal((await run({source:'return Math.max(1, Math.floor(2.9))'})).output,2);
});

test("the parent stops busy or blocked workers at their budget",async()=>{
  for(const source of ['for(;;){}','return /^(a+)+$/.test("a".repeat(36)+"x")','function f(){return f()} return f()','const a=[];for(;;)a.push({x:1})']) {
    const result=await run({source,limits:{runTimeoutMs:250}});
    assert.equal(result.status,"failed");
  }
  assert.equal((await run({source:'return 4'})).output,4);
});

test("input, call, cumulative time, snapshot, and host step deadlines are bounded",async()=>{
  const source='return await ask.ai("answer",{prompt:"hi"})';
  const invoke=async()=>({waiting:true});
  for(const options of [{source:' '.repeat(32769),invoke},{source,invoke,metrics:{calls:1},limits:{maxCalls:1}},
    {source,invoke,metrics:{activeMs:50},limits:{runTimeoutMs:50}},{source,invoke,limits:{snapshotMaxBytes:32}}]){
    const result=await run(options);
    assert.equal(result.status,'failed');
  }
  const result=await run({source:'await step.shell("x",{command:"x",timeoutMs:90000})',limits:{stepTimeoutMs:20},
    invoke:(_call, signal)=>new Promise(resolve=>signal.addEventListener("abort",()=>resolve({ok:false,error:"stopped"}),{once:true}))});
  assert.equal(result.status,'failed');
});

test("cancellation aborts the host effect and drops its late completion",async()=>{
  const controller=new AbortController();
  let started,finish,stopped=false;
  const called=new Promise(resolve=>{started=resolve});
  const result=run({source:'await step.app("x",{app:"a",tool:"b"}); return await step.app("late",{})',signal:controller.signal,
    invoke:({step},signal)=>{assert.equal(step,"x"); started(); signal.addEventListener("abort",()=>{stopped=true}); return new Promise(resolve=>{finish=resolve});}});
  await Promise.race([called,result]);
  controller.abort();
  assert.equal((await result).status,"cancelled");
  assert.equal(stopped,true);
  finish({ok:true,value:1});
});


test("resuming an older snapshot consumes the committed tail before new effects", async () => {
  const source = `const answer = await ask.ai("one", {prompt:"first"});
    const value = await step.file("tail", {path:answer});
    return await step.file("new", {path:value});`;
  const host = recording(async ({kind,input}) => kind === "ask.ai" ? {waiting:true,request:input} : {ok:true,value:input.path+"!"});
  const first = await run({source,invoke:host.invoke});
  host.journal[0] = {...host.journal[0],ok:true,value:"one",completion:1,waiting:false};
  const progress = await run({source,snapshot:first.snapshot,journal:host.journal,invoke:host.invoke});
  assert.equal(progress.output,"one!!");
  const journal = host.journal.slice(0,2).map((e,i)=>({...e,completion:i+1}));
  const tail = [];
  const recovered = await run({source,snapshot:first.snapshot,journal,invoke:call=>{
    tail.push(call.slot); return {ok:true,value:call.input.path+"!"};
  }});
  assert.deepEqual(tail,["new#1"]);
  assert.equal(recovered.output,"one!!");
});

test("completed Promise.race losers never change the replay winner or re-dispatch", async () => {
  const source='return await Promise.race([step.file("slow",{path:"a"}),step.file("fast",{path:"b"})])';
  const host=recording(async({step})=>{ if (step==="slow") await delay(40); return {ok:true,value:step}; });
  const initial=await run({source,invoke:host.invoke});
  assert.equal(initial.output,"fast");
  assert.equal(host.journal.length,2);
  const result=await run({source,journal:host.journal,invoke:()=>assert.fail("unexpected dispatch")});
  assert.equal(result.output,"fast",JSON.stringify(result.error));
});

test("resuming with different source or arguments fails before reaching the host", async () => {
  const source='await ask.ai("confirm",{}); return args.value';
  const host=recording(async()=>({waiting:true}));
  const first=await run({source,args:{value:1},invoke:host.invoke});
  for(const changed of [{source,args:{value:2}},{source:source+'+1',args:{value:1}}]){
    const result=await run({...changed,snapshot:first.snapshot,journal:host.journal,answers:{"confirm#1":1},invoke:()=>assert.fail("unexpected dispatch")});
    assert.equal(result.error?.kind,"SnapshotError");
  }
});

test("a result or IPC request over its byte limit cannot reach the next effect", async () => {
  const seen=[];
  const invoke=({slot})=>{seen.push(slot);return {ok:true,value:"z".repeat(800)}};
  const first=await run({source:'await step.file("one",{path:"a"}); return await step.file("two",{path:"b"})',invoke,limits:{outputMaxBytes:128}});
  assert.equal(first.status,"failed");
  assert.deepEqual(seen,["one#1"]);
  const result=await run({source:'return await step.file("large",{content:"a".repeat(300000)})',invoke});
  assert.equal(result.error?.kind,"LimitExceeded");
  assert.equal(seen.length,1);
});

test("preview compiles source and rejects unavailable capabilities without running it", async () => {
  const { validateScript } = await import("../src/host/workflows/script-runtime.js");
  assert.equal(typeof validateScript, "function");
  for (const source of ["return )", "return await vm.job('x',{})", "return process.cwd()", "return unknownGlobal", "return Math.random()", "await step.unknown('x',{})", 'import {readFile} from "node:fs"; return readFile']) {
    assert.equal((await validateScript(source)).ok, false, source);
  }
  assert.deepEqual(await validateScript('for(;;) { await step.file("file",{}) }'), {ok:true, capabilities:[{kind:"step.file"}]});
  assert.deepEqual(await validateScript('const Math={random(){return 1}}; return Math.random()'), {ok:true});
});

test("a verified retry names one exact intent while committed parallel calls keep their results", async () => {
  const source = 'return await Promise.all([step.file("retry",{path:args.path}), step.file("kept",{path:"b"})])';
  const initial = recording(async ({step}) => ({ok:true,value:step}));
  await run({source,args:{path:"a"},invoke:initial.invoke});
  const {ok,value,completion,...identity} = initial.journal[0];
  const journal = [{...identity,retry:true},initial.journal[1]];
  const seen = [];
  const invoke = call => { seen.push(call.slot); return {ok:true,value:"retried"}; };
  const changed = await run({source,args:{path:"other"},journal,invoke});
  assert.equal(changed.error?.kind,"ReplayDiverged");
  assert.deepEqual(seen,[]);
  const confirmed = await run({source,args:{path:"a"},journal,invoke});
  assert.deepEqual(confirmed.output,["retried","kept"],JSON.stringify(confirmed.error));
  assert.deepEqual(seen,["retry#1"]);
  assert.equal(confirmed.metrics.calls,3);
});
