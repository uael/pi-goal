// No quota: Pi runs on scratch folders against a fake provider that streams scripted replies (test/fake.mjs).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fake, words } from './fake.mjs'
import { scratch, start, until } from './harness.mjs'

const verdict = (v, reason, more = {}) => ({ text: JSON.stringify({ verdict: v, reason }), ...more })
const worker = f => f.requests.filter(r => r.model === 'worker')
const judge = f => f.requests.filter(r => r.model === 'judge')
const said = r => words(r.messages.at(-1))
const trace = f => f.requests.map(r => r.model + ': ' + r.last.slice(0, 70).replace(/\n/g, ' ')).join('\n')

// Runs a test with a fake provider and a Pi on it, and always closes both.
async function session(options, body) {
  if (typeof options === 'function') [options, body] = [{}, options]
  const f = await fake()
  let s
  try {
    s = await start(f, options)
    await body(f, s)
  } catch (error) {
    error.message += '\n--- requests\n' + trace(f) + '\n--- stderr\n' + (s?.rpc.stderr.slice(-600) ?? '')
    throw error
  } finally {
    await s?.close()
    f.close()
  }
}

test('a goal that holds ends, and the check read the goal and the conversation', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'I ran the checks and all 3 pass.' })
    f.script('judge', verdict('met', 'the run shows 3 passed'))
    await s.say('/goal all tests pass')
    assert.equal(worker(f).length, 1)
    assert.equal(judge(f).length, 1)
    assert.match(words(judge(f)[0].messages.at(-1)), /Goal:\nall tests pass[^]*I ran the checks and all 3 pass/)
    assert.deepEqual((await s.states()).map(g => g.status), ['active', 'met'])
    assert.ok(s.shown().some(t => t.includes('goal met: the run shows 3 passed')))
    assert.equal((await s.entries()).filter(e => e.type === 'usage').length, 1, 'the check is counted in the session usage')
  }))

test('a goal that does not hold yet sends one follow-up that names what remains, and the prefix of the session stays as it was', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'Done.' }, { tool: ['bash', { command: 'echo checks ok' }] }, { text: 'I ran the checks: ok.' })
    f.script('judge', verdict('unmet', 'the checks were not run'), verdict('met', 'the checks ran and passed'))
    await s.say('/goal the checks pass')
    assert.equal(worker(f).length, 3)
    assert.match(words(worker(f)[1].messages.at(-1)), /^The goal does not hold yet: the checks were not run\n\nGoal: the checks pass\nKeep working/)
    assert.deepEqual((await s.states()).map(g => [g.status, g.checks]), [['active', 0], ['active', 1], ['met', 2]])
    for (const [a, b] of [[0, 1], [1, 2]]) {
      const before = JSON.stringify(worker(f)[a].messages)
      assert.equal(JSON.stringify(worker(f)[b].messages.slice(0, worker(f)[a].messages.length)), before, 'request ' + b + ' starts with request ' + a)
    }
  }))

test('a blocked goal pauses, and a message of the owner resumes it', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'Which provider should I use?' }, { text: 'Using SES. Done.' })
    f.script('judge', verdict('blocked', 'the owner must pick the provider'), verdict('met', 'SES is wired'))
    await s.say('/goal email works')
    assert.deepEqual((await s.states()).map(g => g.status), ['active', 'paused'])
    assert.equal(worker(f).length, 1, 'nothing was sent while paused')
    await s.say('SES')
    assert.deepEqual((await s.states()).map(g => g.status), ['active', 'paused', 'active', 'met'])
  }))

test('an abort pauses the goal until the owner writes again', () =>
  session(async (f, s) => {
    f.script('worker', { hang: true }, { text: 'Back at it. Done.' })
    f.script('judge', verdict('met', 'done'))
    const n = s.rpc.settled()
    await s.rpc.send({ type: 'prompt', message: '/goal x holds' })
    await until(() => worker(f).length === 1)
    await s.rpc.send({ type: 'abort' })
    await s.rpc.waitSettled(n)
    assert.deepEqual((await s.states()).map(g => [g.status, g.reason]), [['active', undefined], ['paused', 'interrupted']])
    assert.equal(judge(f).length, 0, 'an aborted run is not checked')
    await s.say('go on')
    assert.deepEqual((await s.states()).map(g => g.status), ['active', 'paused', 'active', 'met'])
  }))

test('a goal pauses when the agent calls no tool in three follow-ups in a row', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'one' }, { text: 'two' }, { text: 'three' })
    f.script('judge', verdict('unmet', 'a'), verdict('unmet', 'b'), verdict('unmet', 'c'))
    await s.say('/goal y holds')
    assert.equal(worker(f).length, 3)
    const last = (await s.states()).at(-1)
    assert.equal(last.status, 'paused')
    assert.match(last.reason, /^no tool call in the last 3 replies\. c$/)
  }))

test('a run that ends on a tool result, as a dismissed question does, is not checked', () =>
  session(async (f, s) => {
    f.script('worker', { tool: ['ask', {}] }, { text: 'Done.' })
    f.script('judge', verdict('met', 'done'))
    await s.say('/goal z holds')
    assert.equal(judge(f).length, 0)
    assert.equal((await s.states()).at(-1).status, 'active')
    await s.say('go on')
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('a failed extension prompt does not trigger a deferred check or spend a stall', () =>
  session(async (f, s) => {
    f.script('worker', { status: 403 }, { status: 403 }, { text: 'Recovered.' })
    f.script('judge', verdict('met', 'recovered'))
    await s.say('/goal finish')
    await s.say('/t-capture')
    assert.equal((await s.entries()).filter(e => e.message?.stopReason === 'error').length, 2)
    await new Promise(done => setTimeout(done, 200))
    assert.equal(judge(f).length, 0)
    await s.say('try again')
    assert.equal(judge(f).length, 1)
    assert.match(words(judge(f)[0].messages.at(-1)), /Recovered\./)
    assert.deepEqual((await s.states()).map(g => [g.status, g.checks]), [['active', 0], ['met', 1]])
  }))

test('a check that fails pauses the goal and says why', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'Done.' })
    f.script('judge', { status: 500 })
    await s.say('/goal w holds')
    const last = (await s.states()).at(-1)
    assert.equal(last.status, 'paused')
    assert.match(last.reason, /^the check failed: /)
  }))

test('the goal survives a reload of Pi, and the work goes on after it', () =>
  session(async (f, s) => {
    f.script('worker', { status: 500 }, { text: 'Done.' })
    f.script('judge', verdict('met', 'ok'))
    await s.say('/goal x holds')
    assert.equal((await s.states()).at(-1).status, 'active', 'a run that failed leaves the goal active')
    const t0 = Date.now()
    await s.rpc.send({ type: 'prompt', message: '/t-reload' })
    await s.rpc.waitFor(e => e.type === 'extension_ui_request' && e.method === 'setStatus' && e.at >= t0 && e.statusText?.includes('x holds'))
    await s.rpc.send({ type: 'prompt', message: '/goal' })
    await s.rpc.waitFor(e => e.method === 'notify' && e.at >= t0 && e.message.startsWith('goal: x holds'))
    await s.say('go on')
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('the goal survives a restart of Pi on the same session', async () => {
  const f = await fake()
  let s = await start(f)
  try {
    f.script('worker', { status: 500 })
    await s.say('/goal x holds')
    await s.close({ keep: true })
    f.script('worker', { text: 'Done.' })
    f.script('judge', verdict('met', 'ok'))
    s = await start(f, { resume: s.dir })
    await s.rpc.send({ type: 'prompt', message: '/goal' })
    await s.rpc.waitFor(e => e.method === 'notify' && e.message.startsWith('goal: x holds'))
    await s.say('go on')
    assert.equal((await s.states()).at(-1).status, 'met')
  } finally {
    await s.close()
    f.close()
  }
})

test('the goal survives a compaction', () =>
  session({ compaction: true }, async (f, s) => {
    f.script('worker', { text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { tool: ['ask', {}] }, { text: 'SUMMARY of the work so far' }, { text: 'Done.' })
    f.script('judge', verdict('met', 'ok'))
    for (const n of [1, 2, 3]) await s.say('padding ' + 'word '.repeat(400))
    await s.say('/goal x holds')
    assert.equal((await s.states()).at(-1).status, 'active')
    const r = await s.rpc.send({ type: 'compact' })
    assert.ok(r.success, JSON.stringify(r))
    assert.ok((await s.entries()).some(e => e.type === 'compaction'))
    await s.say('go on')
    assert.equal((await s.states()).at(-1).status, 'met')
    assert.match(words(judge(f)[0].messages.at(-1)), /Goal:\nx holds/)
  }))

test('a model sets, shows and clears the goal from a codemode script', () =>
  session(async (f, s) => {
    const call = code => ({ tool: ['codemode', { code }] })
    f.script('worker', call("return await tools.goal({ condition: 'The audit is complete' })"), { text: 'I looked at the audit.' }, call('return await tools.goal()'), call("return await tools.goal({ condition: '' })"), { text: 'Cleared.' })
    f.script('judge', verdict('unmet', 'item 4 of the audit remains'))
    await s.say('arm your own goal')
    const states = await s.states()
    assert.deepEqual(states.map(g => [g.condition, g.status]), [['The audit is complete', 'active'], ['The audit is complete', 'active'], ['The audit is complete', 'off']])
    assert.equal(judge(f).length, 1, 'a cleared goal is not checked')
    const results = (await s.entries()).filter(e => e.type === 'message' && e.message.role === 'toolResult').map(e => words(e.message))
    assert.match(results[0], /Goal: The audit is complete\n\nWork until it holds/)
    assert.match(results[1], /goal not met: item 4 of the audit remains\nGoal: The audit is complete\nChecks: 1/)
    assert.match(results[2], /Goal cleared$/)
  }))

test('an abort while the check runs pauses the goal and sends no follow-up', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'Done.' })
    f.script('judge', verdict('unmet', 'something remains', { delay: 800 }))
    const n = s.rpc.settled()
    await s.rpc.send({ type: 'prompt', message: '/goal x holds' })
    await until(() => judge(f).length === 1)
    await s.rpc.send({ type: 'abort' })
    await s.rpc.waitSettled(n)
    assert.deepEqual((await s.states()).map(g => g.status), ['active', 'active', 'paused'])
    assert.equal((await s.states()).at(-1).reason, 'interrupted')
    assert.equal(worker(f).length, 1, 'no follow-up ran')
  }))

test('work that runs in the background: no check and no follow-up until it reports, then the run that its report starts is checked', () =>
  session(async (f, s) => {
    f.script('worker', { tool: ['codemode', { code: 'return await tools.job({})' }] }, { text: 'The job runs: I wait for its report.' }, { text: 'The job passed. Done.' })
    f.script('judge', verdict('met', 'the job passed'))
    const n = s.rpc.settled()
    await s.say('/goal the job passes')
    await s.rpc.waitSettled(n + 1)
    await until(() => judge(f).length === 1)
    const report = worker(f).find(r => said(r) === 'job-1 ended: passed')
    assert.ok(report, 'the report started a run')
    assert.ok(judge(f).every(r => r.at > report.at), 'no check ran while the job ran')
    assert.equal(worker(f).filter(r => said(r).startsWith('The goal does not hold yet')).length, 0)
    await s.rpc.waitSettled(n + 1)
    await new Promise(done => setTimeout(done, 200))
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('clear while judging discards the old verdict and follow-up but counts usage', () =>
  session(async (f, s) => {
    f.script('worker', { text: 'Not yet.' })
    const gate = Promise.withResolvers()
    f.script('judge', verdict('unmet', 'old task', { wait: gate.promise }))
    try {
      await s.rpc.send({ type: 'prompt', message: '/goal obsolete' })
      await until(() => judge(f).length === 1)
      await s.rpc.send({ type: 'prompt', message: '/goal off' })
    } finally {
      gate.resolve()
    }
    await s.rpc.waitSettled(0)
    assert.equal((await s.states()).at(-1).status, 'off')
    assert.equal((await goalMessages(s)).length, 0)
    assert.equal((await s.entries()).filter(e => e.type === 'usage').length, 1)
  }))

test('a pending reload gets an idle boundary before the next check and the goal continues once', () =>
  session({ env: { RELOAD_ON_STOP: '1' } }, async (f, s) => {
    f.script('worker', { text: 'Working.' }, { text: 'Done.' })
    f.script('judge', verdict('unmet', 'one step'), verdict('met', 'complete'))
    await s.say('/goal finish')
    await s.rpc.waitFor(e => e.method === 'notify' && e.message === 'goal met: complete')
    assert.equal(worker(f).length, 2)
    assert.equal(judge(f).length, 2)
    assert.equal((await goalMessages(s)).length, 1)
    const entries = await s.entries()
    const reload = entries.findIndex(e => e.customType === 'test-reloaded')
    assert.ok(reload >= 0 && reload < entries.findIndex(e => e.type === 'usage'), 'reload before first verdict')
  }))

test('a nested launch survives restart until its own result, not a similar id or an earlier report', async () => {
  const f = await fake()
  let s = await start(f, { env: { HOLD_JOB: '1' } })
  try {
    f.script('worker', { text: 'Earlier job.' }, { tool: ['codemode', { code: 'return await tools.job({})' }] }, { text: 'Waiting.' }, { text: 'Not my job.' }, { text: 'Done.' })
    f.script('judge', verdict('met', 'passed'))
    await s.say('/t-report job-1')
    await s.say('/goal the job passes')
    assert.equal(judge(f).length, 0)
    await s.close({ keep: true })
    s = await start(f, { resume: s.dir })
    await s.say('/t-report job-10')
    assert.equal(judge(f).length, 0)
    await s.say('/t-report job-1')
    assert.equal(judge(f).length, 1)
    assert.equal((await s.states()).at(-1).status, 'met')
  } finally {
    await s.close()
    f.close()
  }
})

test('an agent that resumes after a failure holds the goal until its next report', () =>
  session({ env: { ADAPTER: '1' } }, async (f, s) => {
    f.script('worker', { text: 'Previous report.' }, { text: 'Waiting.' }, { text: 'Passed.' })
    f.script('judge', verdict('met', 'passed'))
    const id = randomUUID()
    await s.say('/t-report ' + id)
    const owner = (await s.entries())[0].id
    const dir = join(s.dir, 'sessions', 'rex-adapter', owner, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ id, owner, kind: 'agent', status: 'running' }))
    const activity = task => writeFileSync(join(dir, 'activity.json'), JSON.stringify({ task }))
    activity('running')
    await s.say('/goal wait for the resumed agent')
    assert.equal(judge(f).length, 0)
    activity('completed')
    await s.say('/t-report ' + id)
    assert.equal(judge(f).length, 1)
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('a session opened with an existing adapter job waits for its report even without a recorded launch', async () => {
  const f = await fake()
  let s = await start(f)
  try {
    f.script('worker', { text: 'Ready.' }, { text: 'Waiting.' }, { text: 'Done.' })
    f.script('judge', verdict('met', 'passed'))
    await s.say('Start')
    const session = (await s.entries())[0].id
    const id = randomUUID()
    for (const state of ['running', 'exited', 'closed', 'idle', 'another session']) {
      const job = state === 'running' ? id : randomUUID()
      const dir = join(s.dir, 'sessions', 'rex-adapter', session, job)
      mkdirSync(dir, { recursive: true })
      const owner = state === 'another session' ? randomUUID() : session
      writeFileSync(join(dir, 'run.json'), JSON.stringify({ id: job, owner, kind: 'shell', status: 'running', closed: state === 'closed' }))
      writeFileSync(join(dir, 'activity.json'), JSON.stringify({ task: state === 'idle' ? 'completed' : 'running' }))
      if (state === 'exited') writeFileSync(join(dir, 'exit.json'), '{}')
    }
    await s.close({ keep: true })
    s = await start(f, { resume: s.dir, env: { ADAPTER: '1' } })
    await s.say('/goal wait for the existing job')
    assert.equal(judge(f).length, 0)
    await s.say('/t-report ' + id)
    assert.equal(judge(f).length, 1)
    assert.equal((await s.states()).at(-1).status, 'met')
  } finally {
    await s.close()
    f.close()
  }
})

// The compaction windows that ran: from compaction_start to the compaction_end that did not abort.
const windows = s => s.rpc.events.filter(e => e.type === 'compaction_start' || (e.type === 'compaction_end' && !e.aborted)).reduce((all, e) => (e.type === 'compaction_start' ? [...all, [e.at]] : (all.at(-1)?.push(e.at), all)), []).filter(w => w.length === 2)
const goalMessages = async s => (await s.entries()).filter(e => e.type === 'custom_message' && e.customType === 'goal')
const slow = { text: 'SUMMARY of the work so far', delay: 400 }
const pad = async s => { for (let i = 0; i < 3; i++) await s.say('padding ' + 'word '.repeat(400)) }
const padded = [{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }]

test('a compaction that an extension takes over: the goal checks and sends nothing until it is over, and the run that the extension resumes is the one checked', () =>
  session({ compaction: true, env: { CAPTURE: '1' } }, async (f, s) => {
    f.script('worker', ...padded, { text: 'working', tokens: 19000 }, { text: 'captured', tokens: 500 }, slow, { text: 'Resumed. All done.', tokens: 500 })
    f.script('judge', verdict('met', 'done'))
    await pad(s)
    await s.say('/goal x holds')
    await until(() => judge(f).length === 1)
    await s.rpc.waitSettled(1)
    await new Promise(done => setTimeout(done, 300))
    const [compaction] = windows(s)
    assert.ok(compaction && compaction[1] - compaction[0] >= 300, 'the compaction ran long enough to see a message sent during it')
    const during = worker(f).filter(r => r.at > compaction[0] && r.at < compaction[1])
    assert.deepEqual(during.map(r => said(r).slice(0, 14)), ['<conversation>'])
    assert.equal(worker(f).filter(r => said(r).startsWith('The goal does not hold yet')).length, 0, 'the interrupted runs got no follow-up')
    assert.equal(judge(f).length, 1, 'the interrupted runs and the capture were not checked')
    assert.ok(judge(f)[0].at > compaction[1], 'no check ran before the compaction was over')
    assert.equal(said(worker(f).at(-1)), 'Resume the work that the capture interrupted.')
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('a compaction that an extension takes over and does not resume: the goal is checked and goes on once it is over, and once', () =>
  session({ compaction: true, env: { CAPTURE: '1', NO_RESUME: '1' } }, async (f, s) => {
    f.script('worker', ...padded, { text: 'working', tokens: 19000 }, { text: 'captured', tokens: 500 }, slow, { text: 'All done.', tokens: 500 })
    f.script('judge', verdict('unmet', 'item 1 remains'), verdict('met', 'done'))
    await pad(s)
    await s.say('/goal x holds')
    await until(() => judge(f).length === 2)
    await new Promise(done => setTimeout(done, 300))
    const [compaction] = windows(s)
    const entries = await s.entries()
    const followUps = worker(f).filter(r => said(r).startsWith('The goal does not hold yet'))
    assert.equal(followUps.length, 1)
    assert.equal(followUps[0].at > compaction[1], true, 'sent after the compaction')
    assert.ok(judge(f).every(r => r.at > compaction[1]), 'no check ran before the compaction was over')
    assert.match(words(judge(f)[0].messages.at(-1)), /SUMMARY OF EARLIER WORK: SUMMARY of the work so far/)
    assert.ok(entries.findIndex(e => e.type === 'compaction') < entries.findIndex(e => e.type === 'custom_message' && e.customType === 'goal'))
    assert.equal((await goalMessages(s)).length, 1)
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('a capture that an extension asks for while the session waits: no check and no follow-up until the compaction after it is over, then the goal goes on', () =>
  session({ compaction: true }, async (f, s) => {
    f.script('worker', ...padded, { status: 500 }, { text: 'captured', tokens: 500 }, slow, { text: 'All done.', tokens: 500 })
    f.script('judge', verdict('unmet', 'item 1 remains'), verdict('met', 'done'))
    await pad(s)
    await s.say('/goal x holds')
    assert.equal((await s.states()).at(-1).status, 'active', 'a run that failed leaves the goal active while the session waits')
    const n = s.rpc.settled()
    await s.say('/t-capture')
    await s.rpc.waitSettled(n + 1)
    await until(() => judge(f).length === 2)
    await new Promise(done => setTimeout(done, 300))
    const [compaction] = windows(s)
    assert.ok(compaction, 'the extension compacted after the capture')
    const capture = worker(f).findIndex(r => said(r) === 'capture before the compaction.')
    assert.equal(said(worker(f)[capture + 1]).slice(0, 14), '<conversation>', 'the capture run ended at its own reply, and the compaction came next')
    assert.ok(judge(f).every(r => r.at > compaction[1]), 'no check ran before the compaction was over')
    assert.match(words(judge(f)[0].messages.at(-1)), /SUMMARY OF EARLIER WORK: SUMMARY of the work so far/)
    const followUps = worker(f).filter(r => said(r).startsWith('The goal does not hold yet'))
    assert.equal(followUps.length, 1)
    assert.ok(followUps[0].at > compaction[1], 'sent after the compaction')
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('a failed summary after a capture does not start another goal request', () =>
  session({ compaction: true }, async (f, s) => {
    f.script('worker', ...padded, { status: 403 }, { text: 'captured' }, { status: 403 }, { text: 'Recovered.' })
    f.script('judge', verdict('met', 'recovered'))
    await pad(s)
    await s.say('/goal finish')
    await s.say('/t-capture')
    await s.rpc.waitFor(e => e.type === 'compaction_end' && e.errorMessage)
    await new Promise(done => setTimeout(done, 200))
    assert.equal(judge(f).length, 0)
    await s.say('try again')
    assert.equal(judge(f).length, 1)
    assert.match(words(judge(f)[0].messages.at(-1)), /Recovered\./)
  }))

test('a threshold compaction that no extension takes over is Pi\'s own: the goal is checked after it, on the compacted context', () =>
  session({ compaction: true }, async (f, s) => {
    f.script('worker', ...padded, { text: 'working', tokens: 19000 }, slow, { text: 'Done.', tokens: 500 })
    f.script('judge', verdict('unmet', 'item remains'), verdict('met', 'done'))
    await pad(s)
    await s.say('/goal x holds')
    const entries = await s.entries()
    assert.ok(entries.findIndex(e => e.type === 'compaction') < entries.findIndex(e => e.type === 'custom_message' && e.customType === 'goal'))
    assert.match(words(judge(f)[0].messages.at(-1)), /SUMMARY OF EARLIER WORK: SUMMARY of the work so far/)
    assert.equal((await s.states()).at(-1).status, 'met')
  }))

test('print mode: pi -p works until the goal holds, then exits', async () => {
  const f = await fake()
  const { dir, args, options } = scratch(f)
  try {
    f.script('worker', { text: 'Done.' }, { tool: ['bash', { command: 'echo checks ok' }] }, { text: 'The checks pass.' })
    f.script('judge', verdict('unmet', 'run the checks'), verdict('met', 'the checks ran'))
    const pi = spawn('pi', ['-p', ...args, '/goal the checks pass'], { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    pi.stdout.on('data', d => (out += d))
    const code = await new Promise(done => pi.on('exit', done))
    assert.equal(code, 0)
    assert.equal(worker(f).length, 3)
    assert.equal(judge(f).length, 2)
    assert.match(out, /The checks pass\./)
  } finally {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
