// node test/run-eval.mjs <out.json> <provider/id,...> [repeat] [budget]: runs test/eval.ts in a Pi process.
import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { Rpc } from './rpc.mjs'
const [file, models, repeat = '1', budget = ''] = process.argv.slice(2)
const out = resolve(file)
const extra = process.env.GOAL_EXT ? ['-e', process.env.GOAL_EXT] : []
const env = { ...process.env, GOAL_OUT: out, GOAL_MODELS: models, GOAL_REPEAT: repeat, ...(budget && { GOAL_BUDGET: budget }) }
rmSync(out, { force: true })
const pi = new Rpc(['--no-session', '--no-extensions', ...extra, '-e', new URL('./eval.ts', import.meta.url).pathname], { cwd: '/tmp', env })
pi.child.stderr.pipe(process.stderr)
await pi.send({ type: 'prompt', message: '/eval' })
while (!existsSync(out)) await new Promise(done => setTimeout(done, 500))
await pi.close()
console.error(pi.stderr.trim().split('\n').length + ' lines on stderr')
