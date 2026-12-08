import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { test } from 'node:test'
import { validateScript } from '../src/host/workflows/script-runtime.js'

test('preview rejects an unavailable outer capability even when nested scopes bind the same name', async () => {
  for (const source of [
    'function f(step){ return step.custom() } return step.custom()',
    'const f=({x:[step]})=>step.custom(); return step.custom()',
    'const f=function step(){ return step.custom() }; return step.custom()',
    'try {} catch({x:step}) { step.custom() } return step.custom()',
    '{ const step={custom(){}}; step.custom() } return step.custom()',
    'for(const step of []) step.custom(); return step.custom()',
    'switch(1){case 1: const step={custom(){}};step.custom();} return step.custom()',
    'function f(x=step.custom()) { var step; } return 1',
    'function f(){ {var step} return step.custom() } return step.custom()',
    'function f(Math) { return Math.random() } return Math.random()',
  ]) {
    const result = await validateScript(source)
    assert.equal(result.ok, false, source)
    assert.equal(result.error.kind, 'Unavailable', source)
  }
})

test('valid local capability names can coexist with a supported global host call', async () => {
  for (const local of [
    'function f({x:[step]}){ return step.custom() }',
    'const f=function step(){ return step.custom() };',
    'try {} catch({x:step}) { step.custom() }',
    '{ const step={custom(){}}; step.custom() }',
    'for(const step of []) step.custom();',
    'function f(){ { var step={custom(){}} } return step.custom() }',
  ]) {
    const source = local + ' return await step.file("write",{});'
    assert.equal((await validateScript(source)).ok, true, source)
  }
})

test('preview worker reports literal host selections from global calls only', async () => {
  const source = `
    function local(step) { step.file("ignore",{}) }
    await step.app("read",{app:"momo-harness",tool:"read",args:{path:"secret-free-note"}});
    await step.shell("dynamic",{shell:"bash",...args});
    await step.shell("static",{...args,shell:"pwsh"});
    await ask.ai("ask",{prompt:"draft"});
  `
  const worker = new Worker(new URL('../src/host/workflows/script-worker.js', import.meta.url), {
    execArgv: [], workerData: { source, args: {}, answers: {}, journal: [], limits: { runTimeoutMs: 5000, outputMaxBytes: 12288 }, validateOnly: true },
  })
  try {
    const result = await new Promise((resolve, reject) => {
      worker.on('error', reject)
      worker.on('message', msg => { if (msg.type === 'end') resolve(msg.outcome) })
    })
    assert.equal(result.status, 'done')
    assert.deepEqual(result.output.capabilities, [
      { kind: 'step.app', input: { app: 'momo-harness', tool: 'read' } },
      { kind: 'step.shell' }, { kind: 'step.shell', input: { shell: 'pwsh' } }, { kind: 'ask.ai' },
    ])
  } finally { await worker.terminate() }
})
