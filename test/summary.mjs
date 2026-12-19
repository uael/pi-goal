// node test/summary.mjs <result.json>...: accuracy, tokens, cost and time of each model on the cases.
import { readFileSync } from 'node:fs'
const rows = process.argv.slice(2).flatMap(f => JSON.parse(readFileSync(f, 'utf8')))
for (const model of [...new Set(rows.map(r => r.model))]) {
  const mine = rows.filter(r => r.model === model)
  const ok = mine.filter(r => r.verdict)
  const known = ok.filter(r => r.truth !== 'unknown')
  const avg = f => ok.reduce((s, r) => s + f(r), 0) / (ok.length || 1)
  const ms = ok.map(r => r.ms).sort((a, b) => a - b)
  if (known.length) {
    const right = known.filter(r => r.verdict === r.truth)
    const falseMet = known.filter(r => r.verdict === 'met' && r.truth !== 'met')
    const missed = known.filter(r => r.verdict !== 'met' && r.truth === 'met')
    console.log(model + ': ' + right.length + '/' + known.length + ' right, ' + (mine.length - ok.length) + ' errors, ' + falseMet.length + ' false met, ' + missed.length + ' met missed')
  } else console.log(model + ': ' + ok.length + ' real conversations, verdicts ' + JSON.stringify(Object.fromEntries(Object.entries(Object.groupBy(ok, r => r.verdict)).map(([k, v]) => [k, v.length]))))
  const input = ok.map(r => r.usage.input + r.usage.cacheRead + r.usage.cacheWrite).sort((a, b) => a - b)
  console.log('  input ' + Math.round(avg(r => r.usage.input + r.usage.cacheRead + r.usage.cacheWrite)) + ' tokens (max ' + input.at(-1) + '), output ' + Math.round(avg(r => r.usage.output)) + ' tokens, cost $' + avg(r => r.usage.cost?.total ?? 0).toFixed(5) + ' per check, median ' + ms[Math.floor(ms.length / 2)] + ' ms, max ' + ms.at(-1) + ' ms')
  for (const r of known.filter(r => r.verdict !== r.truth)) console.log('  WRONG ' + r.case + ': ' + r.truth + ' read as ' + r.verdict + ' — ' + r.reason.slice(0, 160))
  for (const r of mine.filter(r => r.error)) console.log('  ERROR ' + r.case + ': ' + r.error.slice(0, 120))
}
