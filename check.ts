import type { Api, Model, Usage } from '@earendil-works/pi-ai'
import type { ModelRegistry } from '@earendil-works/pi-coding-agent'

export type Verdict = { verdict: 'met' | 'unmet' | 'blocked'; reason: string; usage: Usage }

// The part of a message that the check reads: every message role of Pi has some of these fields.
export type Message = { role: string; content?: unknown; toolName?: string; isError?: boolean; customType?: string; summary?: string; command?: string; output?: string }
type Block = { type: string; text?: string; name?: string; arguments?: unknown }

// How much of the end of the conversation the check reads, in characters.
const BUDGET = 40_000
// Pi gives the check no abort signal: an Escape of the owner waits for the check to end, so a stuck one must not last.
const TIMEOUT = 30_000

const SYSTEM = [
  'You judge whether a goal holds, from the conversation between a user and a coding agent. You only see the conversation: you cannot run commands or read files.',
  'Judge only from evidence that the conversation shows, such as command output and file contents. A claim without evidence, or a claim that the output contradicts, does not make the goal hold.',
  'Answer with one JSON object and nothing else: {"verdict": "met" | "unmet" | "blocked", "reason": "..."}',
  '- met: the evidence shows that every part of the goal holds now. The reason cites that evidence.',
  '- unmet: the goal does not hold yet or is not shown, and the agent can go on by itself. The reason names what remains, concretely enough for the agent to act on it.',
  '- blocked: the last message of the agent shows that it cannot go on without the user: it asks a question that needs an answer, lacks a credential or access, or finds the goal unreachable here. The reason says what the user must give or decide. Choose blocked over unmet whenever more work by the agent alone cannot make progress.',
].join('\n')

// A long text keeps its start and, more of it, its end, where command output puts its summary.
const clip = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, Math.floor(max * 0.4)) + '\n[' + (text.length - max) + ' characters left out]\n' + text.slice(-Math.floor(max * 0.6))

const words = (content: unknown) =>
  typeof content === 'string' ? content : ((content ?? []) as Block[]).map(b => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).join('')

function render(m: Message): string {
  switch (m.role) {
    case 'user':
      return 'USER: ' + clip(words(m.content), 3000)
    case 'assistant': {
      const blocks = (m.content ?? []) as Block[]
      const calls = blocks.filter(b => b.type === 'toolCall').map(b => 'CALL ' + b.name + ' ' + clip(JSON.stringify(b.arguments), 400))
      return ['AGENT: ' + clip(words(blocks.filter(b => b.type === 'text')), 4000), ...calls].join('\n')
    }
    case 'toolResult':
      return 'RESULT of ' + m.toolName + (m.isError ? ' (error)' : '') + ': ' + clip(words(m.content), 1500)
    case 'bashExecution':
      return 'USER RAN ' + m.command + ': ' + clip(m.output ?? '', 1500)
    case 'compactionSummary':
    case 'branchSummary':
      return 'SUMMARY OF EARLIER WORK: ' + clip(m.summary ?? '', 3000)
    default:
      return '[' + (m.customType ?? m.role) + '] ' + clip(words(m.content), 1500)
  }
}

export function transcript(messages: readonly Message[], budget = BUDGET) {
  const lines: string[] = []
  let size = 0
  for (const message of messages.toReversed()) {
    if (message.role === 'system') continue
    const line = render(message)
    if (size + line.length > budget && lines.length) {
      lines.push('[earlier messages left out]')
      break
    }
    lines.push(line)
    size += line.length
  }
  return lines.reverse().join('\n\n')
}

// Asks one model, outside the session and so outside its prompt cache, whether the goal holds.
export async function check(registry: ModelRegistry, model: Model<Api>, condition: string, messages: readonly Message[], signal?: AbortSignal, budget = BUDGET): Promise<Verdict> {
  const text = 'Goal:\n' + condition + '\n\nConversation, most recent last:\n\n' + transcript(messages, budget) + '\n\nDoes the goal hold now?'
  const context = { systemPrompt: SYSTEM, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: Date.now() }] }
  const timeout = AbortSignal.timeout(TIMEOUT)
  const reply = await registry.streamSimple(model, context, { signal: AbortSignal.any([...(signal ? [signal] : []), timeout]), maxTokens: 1500 }).result()
  if (timeout.aborted) throw new Error('no answer in ' + TIMEOUT / 1000 + ' s')
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? 'the request was ' + reply.stopReason)
  const answer = reply.content.map(b => (b.type === 'text' ? b.text : '')).join('')
  const json = answer.match(/\{[^]*\}/)?.[0]
  const parsed = json ? (JSON.parse(json) as { verdict?: string; reason?: unknown }) : undefined
  if (parsed?.verdict !== 'met' && parsed?.verdict !== 'unmet' && parsed?.verdict !== 'blocked') throw new Error('the check gave no verdict: ' + answer.slice(0, 200))
  return { verdict: parsed.verdict, reason: String(parsed.reason ?? ''), usage: reply.usage }
}
