import { Type } from 'typebox'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'
import { check, type Message } from './check.ts'

const ENTRY = 'goal'
// How many follow-ups in a row may get no tool call from the agent before the goal pauses.
const STALL = 3

type Goal = { condition: string; status: 'active' | 'paused' | 'met' | 'off'; checks: number; stalls: number; reason?: string }

const directive = (condition: string) =>
  'Goal: ' + condition + '\n\nWork until it holds. After each stop an independent check reads the conversation to decide, so show the evidence in it, such as command output, instead of only claiming the result.'

const line = (goal: Goal) =>
  goal.status === 'off' ? 'goal cleared' : goal.status === 'met' ? 'goal met: ' + goal.reason : goal.status === 'paused' ? 'goal paused: ' + goal.reason : goal.reason ? 'goal not met: ' + goal.reason : 'goal: ' + goal.condition

const describe = (goal?: Goal) => (goal ? line(goal) + '\nGoal: ' + goal.condition + (goal.checks ? '\nChecks: ' + goal.checks : '') : 'No goal')

// Whether the agent called a tool since the last message that asked it to work.
function worked(messages: readonly Message[]) {
  for (const m of messages.toReversed()) {
    if (m.role === 'user' || (m.role === 'custom' && m.customType === ENTRY)) return false
    if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'toolCall')) return true
  }
  return false
}

export default function (pi: ExtensionAPI) {
  // An extension that cancels a compaction usually makes it once the run settles. "refused" marks that case for this run:
  // the goal then lets the run settle instead of continuing it. "compaction" is the one under way, "ended" ends it.
  let refused = false
  let compaction: Promise<void> | undefined
  let ended: (() => void) | undefined

  const read = (ctx: ExtensionContext) => {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'custom' && e.customType === ENTRY)
    const goal = entry?.type === 'custom' ? (entry.data as Goal) : undefined
    return goal?.status === 'off' ? undefined : goal
  }

  // The footer shows a goal that is not over.
  function status(ctx: ExtensionContext, goal?: Goal) {
    const live = goal?.status === 'active' || goal?.status === 'paused'
    ctx.ui.setStatus(ENTRY, live ? '◎ ' + (goal.status === 'paused' ? 'paused · ' : '') + goal.condition.slice(0, 40) + (goal.condition.length > 40 ? '…' : '') + (goal.checks ? ' · ' + goal.checks + ' checks' : '') : undefined)
  }

  function save(ctx: ExtensionContext, goal: Goal) {
    pi.appendEntry(ENTRY, goal)
    status(ctx, goal)
    if (goal.status === 'met' || goal.status === 'paused') ctx.ui.notify(line(goal), goal.status === 'met' ? 'info' : 'warning')
  }

  const begin = (ctx: ExtensionContext, condition: string) => save(ctx, { condition, status: 'active', checks: 0, stalls: 0 })

  function checker(ctx: ExtensionContext) {
    const name = (pi.getSettings() as { goal?: { model?: string } }).goal?.model
    const [provider, ...id] = (name ?? '').split('/')
    const model = name ? ctx.modelRegistry.find(provider!, id.join('/')) : ctx.model
    if (!model) throw new Error(name ? 'no model ' + name : 'no model')
    return model
  }

  // Decides whether the goal holds. Returns the follow-up that keeps the agent working, or nothing when the goal ended.
  async function judge(ctx: ExtensionContext, goal: Goal, messages: readonly Message[]) {
    let verdict
    let model
    try {
      model = checker(ctx)
      ctx.ui.setWorkingMessage('Checking the goal…')
      verdict = await check(ctx.modelRegistry, model, goal.condition, messages, ctx.signal)
    } catch (error) {
      return void save(ctx, { ...goal, status: 'paused', reason: 'the check failed: ' + (error as Error).message })
    } finally {
      ctx.ui.setWorkingMessage()
    }
    pi.appendUsage({ kind: 'goal check', provider: model.provider, model: model.id, usage: verdict.usage })
    const next = { ...goal, checks: goal.checks + 1, reason: verdict.reason }
    if (verdict.verdict === 'met') return void save(ctx, { ...next, status: 'met' })
    if (verdict.verdict === 'blocked') return void save(ctx, { ...next, status: 'paused' })
    const stalls = worked(messages) ? 0 : goal.stalls + 1
    if (stalls >= STALL) return void save(ctx, { ...next, status: 'paused', stalls, reason: 'no tool call in the last ' + STALL + ' replies. ' + verdict.reason })
    save(ctx, { ...next, stalls })
    return 'The goal does not hold yet: ' + verdict.reason + '\n\nGoal: ' + goal.condition + '\nKeep working on it, and show the evidence in the conversation when you think it holds.'
  }

  // The normal stop of a run, before it settles: the check runs here, so that the follow-up goes on in the same run.
  pi.on('agent_before_settle', async (event, ctx) => {
    const goal = read(ctx)
    const { contextMessages, pendingMessages } = event.context
    if (goal?.status !== 'active' || event.outcome !== 'completed' || event.continue || pendingMessages.length || refused) return
    // A run that ends on a tool result, such as a question that was dismissed, waits for its answer.
    if (contextMessages.at(-1)?.role !== 'assistant') return
    const text = await judge(ctx, goal, contextMessages)
    if (text) return { entries: [...event.entries, { type: 'custom_message', customType: ENTRY, content: text, display: false }], continue: true }
  })

  // The run settled while an extension was about to compact: check now, and go on once the compaction is over, unless
  // something else started meanwhile, such as the run that the extension resumes after its compaction.
  async function afterCompaction(ctx: ExtensionContext, goal: Goal) {
    const at = () => ctx.sessionManager.getBranch().findLast(e => e.type === 'message' || e.type === 'custom_message')?.id
    const before = at()
    const text = await judge(ctx, goal, ctx.sessionManager.buildSessionProjection().messages)
    await compaction
    await new Promise(done => setTimeout(done))
    if (text && ctx.isIdle() && !ctx.hasPendingMessages() && at() === before) pi.sendMessage({ customType: ENTRY, content: text, display: false }, { triggerTurn: true })
  }

  pi.on('agent_settled', (event, ctx) => {
    const goal = read(ctx)
    const waited = refused
    refused = false
    if (goal?.status !== 'active') return
    if (event.aborted) return save(ctx, { ...goal, status: 'paused', reason: 'interrupted' })
    // After a reload during the check, the context is stale and the call fails: the goal then waits for the next stop.
    if (waited) afterCompaction(ctx, goal).catch(() => {})
  })

  pi.on('session_before_compact', () => {
    compaction ??= new Promise(done => (ended = done))
  })
  const over = () => {
    compaction = undefined
    ended?.()
  }
  pi.on('session_compact', () => {
    refused = false
    over()
  })
  pi.on('session_compact_failed', event => {
    refused ||= event.aborted
    over()
  })

  // A message of the owner resumes a paused goal.
  pi.on('input', (event, ctx) => {
    const goal = read(ctx)
    if (goal?.status === 'paused' && event.source !== 'extension') save(ctx, { ...goal, status: 'active', stalls: 0, reason: undefined })
  })

  const show = (_: unknown, ctx: ExtensionContext) => {
    refused = false
    status(ctx, read(ctx))
  }
  pi.on('session_start', show)
  pi.on('session_tree', show)

  pi.registerEntryRenderer<Goal>(ENTRY, (entry, _options, theme) => {
    const goal = entry.data!
    const color = goal.status === 'met' ? 'success' : goal.status === 'paused' ? 'warning' : 'accent'
    return new Text(theme.fg(color, '◎ ' + line(goal)), 1, 0)
  })

  pi.registerCommand('goal', {
    description: 'Work until a condition holds: /goal <condition>. Alone it shows the goal; resume continues a paused one; off clears it',
    getArgumentCompletions: prefix => ['resume', 'off'].filter(word => word.startsWith(prefix)).map(word => ({ value: word, label: word })),
    handler: async (args, ctx) => {
      const arg = args.trim()
      const goal = read(ctx)
      if (!arg) return ctx.ui.notify(describe(goal), 'info')
      if (arg === 'off') return goal ? save(ctx, { ...goal, status: 'off' }) : ctx.ui.notify('No goal', 'info')
      if (arg === 'resume' && goal?.status !== 'paused') return ctx.ui.notify('No paused goal', 'info')
      if (arg === 'resume') save(ctx, { ...goal!, status: 'active', stalls: 0, reason: undefined })
      else begin(ctx, arg)
      const idle = ctx.isIdle()
      pi.sendUserMessage(directive(arg === 'resume' ? goal!.condition : arg), { deliverAs: 'steer' })
      // A one-shot mode, such as print mode, exits when the command returns: there the command lasts as long as its run.
      // The session counts as idle until the run starts, a moment after the message was sent.
      if (idle && !ctx.hasUI) {
        for (let i = 0; i < 500 && ctx.isIdle(); i++) await new Promise(done => setTimeout(done, 10))
        await ctx.waitForIdle()
      }
    },
  })

  // The same for a model, from a codemode script: it can arm its own goal.
  pi.registerTool({
    name: 'goal',
    label: 'Goal',
    description:
      'Set, show or clear the goal of this session: pass a condition to set it, an empty string to clear it, nothing to show it. While a goal is active, an independent check reads the conversation at each normal stop and, when the condition does not hold yet, sends a follow-up that names what remains. Show the evidence in the conversation, such as command output, so that the check can see it.',
    parameters: Type.Object({ condition: Type.Optional(Type.String({ description: 'What must hold for the goal to be met. An empty string clears the goal.' })) }),
    exposure: 'codemode',
    async execute(_id, { condition }, _signal, _update, ctx) {
      const goal = read(ctx)
      const text = condition === undefined ? describe(goal) : condition.trim() ? (begin(ctx, condition.trim()), directive(condition.trim())) : (goal && save(ctx, { ...goal, status: 'off' }), 'Goal cleared')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })
}
