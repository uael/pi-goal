// Pi extension that measures the check on the cases of cases.mjs: accuracy, tokens, cost and time for each model.
// GOAL_MODELS=provider/id,... GOAL_REPEAT=n GOAL_BUDGET=chars GOAL_OUT=file.json pi --mode rpc --no-session --no-extensions -e test/eval.ts
import { readFileSync, writeFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { check } from '../check.ts'
import { cases as own } from './cases.mjs'

// GOAL_CASES=file.json replaces the cases with others of the same shape, such as real conversations of unknown answer.
const cases = process.env.GOAL_CASES ? (JSON.parse(readFileSync(process.env.GOAL_CASES, 'utf8')) as typeof own) : own

export default function (pi: ExtensionAPI) {
  pi.registerCommand('eval', {
    description: 'Measure the goal check',
    handler: async (_, ctx) => {
      const rows: unknown[] = []
      const budget = process.env.GOAL_BUDGET ? Number(process.env.GOAL_BUDGET) : undefined
      for (const id of process.env.GOAL_MODELS!.split(',')) {
        const [provider, ...rest] = id.split('/')
        const model = ctx.modelRegistry.find(provider!, rest.join('/'))
        if (!model) throw new Error('no model ' + id)
        const jobs = cases.filter(c => new RegExp(process.env.GOAL_ONLY ?? '').test(c.id)).flatMap(c => Array.from({ length: Number(process.env.GOAL_REPEAT ?? 1) }, () => c))
        let next = 0
        await Promise.all(Array.from({ length: 4 }, async () => {
          while (next < jobs.length) {
            const c = jobs[next++]!
            const start = Date.now()
            try {
              const v = await check(ctx.modelRegistry, model, c.goal, c.messages, undefined, budget)
              rows.push({ model: id, case: c.id, truth: c.truth, verdict: v.verdict, reason: v.reason, usage: v.usage, ms: Date.now() - start })
              process.stderr.write(id + ' ' + c.id + ' ' + v.verdict + ' ' + (Date.now() - start) + ' ms\n')
            } catch (error) {
              rows.push({ model: id, case: c.id, truth: c.truth, error: (error as Error).message, ms: Date.now() - start })
              process.stderr.write(id + ' ' + c.id + ' ERROR ' + (error as Error).message + '\n')
            }
          }
        }))
      }
      writeFileSync(process.env.GOAL_OUT!, JSON.stringify(rows))
    },
  })
}
