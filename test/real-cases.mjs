// node test/real-cases.mjs <out.json> <count>: real conversations cut at a normal stop of the agent, to measure cost and time on real sizes.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
const [out, count = '24'] = process.argv.slice(2)
const root = join(homedir(), '.pi/agent/sessions')
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile() && e.name.endsWith('.jsonl') && !e.parentPath.includes('rex-adapter'))
  .map(e => join(e.parentPath, e.name))
  .map(f => [f, statSync(f)])
  .filter(([, s]) => s.size > 300_000 && s.size < 40_000_000)
  .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)
  .slice(0, 40)
  .map(([f]) => f)
const cases = []
let seed = 7
const random = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296)
for (const file of files) {
  const messages = readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { const e = JSON.parse(l); return e.type === 'message' ? [e.message] : [] } catch { return [] } })
  const stops = messages.flatMap((m, i) => (m.role === 'assistant' && m.stopReason === 'stop' && i > 20 ? [i] : []))
  if (stops.length < 3) continue
  const at = stops[Math.floor(random() * stops.length)]
  cases.push({ id: file.split('/').pop().slice(0, 40) + '@' + at, truth: 'unknown', goal: 'The latest request of the user is fully done', messages: messages.slice(0, at + 1) })
}
writeFileSync(out, JSON.stringify(cases.slice(0, Number(count))))
console.log(cases.length + ' conversations, ' + cases.slice(0, Number(count)).map(c => c.messages.length).join(' ') + ' messages')
