// Starts "pi --mode rpc" with the goal and test/helper.ts, on a scratch folder and a fake provider: no quota is used.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Rpc } from './rpc.mjs'

const repo = new URL('..', import.meta.url).pathname
const model = (id, price) => ({ id, name: id, reasoning: false, input: ['text'], cost: { input: price, output: price, cacheRead: 0, cacheWrite: 0 }, contextWindow: 20_000, maxTokens: 2000 })

// Polls until the test holds: for what only the fake provider sees, such as a request.
export async function until(test, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 10))) if (test()) return
  throw new Error('not reached in ' + ms + ' ms')
}

// A scratch folder for Pi, with the fake provider: "worker" does the work and "judge" checks the goal. Options: resume (the
// folder of an earlier start), env, compaction. Returns the folder, the arguments and the spawn options for Pi.
export function scratch(f, { resume, env = {}, compaction = false } = {}) {
  const dir = resume ?? mkdtempSync(join(tmpdir(), 'pi-goal-'))
  for (const d of ['agent', 'home', 'work', 'sessions']) mkdirSync(dir + '/' + d, { recursive: true })
  writeFileSync(dir + '/agent/models.json', JSON.stringify({ providers: { fake: { baseUrl: f.url, api: 'openai-completions', apiKey: 'fake', models: [model('worker', 1), model('judge', 0.1)] } } }))
  writeFileSync(dir + '/agent/settings.json', JSON.stringify({ defaultProvider: 'fake', defaultModel: 'worker', defaultThinkingLevel: 'off', defaultTools: ['+codemode'], goal: { model: 'fake/judge' }, retry: { enabled: false }, compaction: compaction ? { enabled: true, reserveTokens: 2000, keepRecentTokens: 300 } : { enabled: false } }))
  const extensions = [repo, repo + 'test/helper.ts']
  if (env.RELOAD_ON_STOP) extensions.reverse()
  return {
    dir,
    args: ['--no-skills', '--no-context-files', '--session-dir', dir + '/sessions', ...(resume ? ['--continue'] : []), ...extensions.flatMap(path => ['-e', path])],
    options: { cwd: dir + '/work', env: { ...process.env, HOME: dir + '/home', PI_CODING_AGENT_DIR: dir + '/agent', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', ...env } },
  }
}

// Starts "pi --mode rpc" on such a folder.
export async function start(f, options) {
  const { dir, args, options: spawnOptions } = scratch(f, options)
  const rpc = new Rpc(args, spawnOptions)
  let file
  const entries = async () => {
    file ??= (await rpc.send({ type: 'get_state' })).data.sessionFile
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  }
  return {
    dir,
    rpc,
    // Sends a prompt and waits for the run, with everything that the goal adds to it, to settle.
    async say(message, ms = 60_000) {
      const n = rpc.settled()
      const r = await rpc.send({ type: 'prompt', message })
      if (!r.success) throw new Error(JSON.stringify(r))
      await rpc.waitSettled(n, ms)
    },
    entries,
    // The states of the goal, in order, as the session recorded them.
    states: async () => (await entries()).filter(e => e.type === 'custom' && e.customType === 'goal').map(e => e.data),
    // The text of what the extension showed: notices and the footer.
    shown: () => rpc.events.filter(e => e.type === 'extension_ui_request').map(e => e.message ?? e.statusText).filter(Boolean),
    // Stops Pi and removes its folder, unless a later start resumes it.
    async close({ keep = false } = {}) {
      await rpc.close()
      if (!keep) rmSync(dir, { recursive: true, force: true })
    },
  }
}
