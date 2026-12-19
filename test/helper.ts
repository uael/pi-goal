// Extensions that the tests load next to the goal, to do what a person or another extension does.
import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export default function (pi: ExtensionAPI) {
  // /reload, as in the TUI.
  pi.registerCommand('t-reload', { description: 'Reload', handler: async (_, ctx) => void (await ctx.reload()) })

  if (process.env.ADAPTER) pi.registerTool({
    name: 'rex_tasks',
    label: 'Tasks',
    description: 'Adapter present',
    parameters: Type.Object({}),
    async execute() { throw Error('Recovery must not call a tool') },
  })

  // A package update must run at an idle boundary. The fresh extension marks the order in the session.
  pi.on('agent_before_settle', () => {
    if (process.env.RELOAD_ON_STOP) pi.events.emit('goal:defer', {})
  })
  pi.on('agent_settled', () => {
    if (!process.env.RELOAD_ON_STOP) return
    delete process.env.RELOAD_ON_STOP
    pi.sendUserMessage('/t-reload', { expandPromptTemplates: true })
  })
  pi.on('session_start', event => {
    if (event.reason === 'reload') pi.appendEntry('test-reloaded', {})
  })
  pi.registerCommand('t-report', {
    description: 'Report completion',
    handler: async id => pi.sendMessage({ customType: 'job', content: id + ' complete', details: { results: [{ id }] }, display: true }, { triggerTurn: true }),
  })

  // A question that the owner dismisses: its tool result ends the run.
  pi.registerTool({
    name: 'ask',
    label: 'Ask',
    description: 'Ask the owner, who dismisses the question',
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: 'text', text: 'dismissed' }], details: undefined, terminate: true }
    },
  })

  // A job that runs in the background and reports its end once the session waits, as a job runner does.
  let job: string | undefined
  pi.registerTool({
    name: 'job',
    label: 'Job',
    description: 'Start a job in the background',
    parameters: Type.Object({}),
    async execute() {
      job = 'job-1'
      return { content: [{ type: 'text', text: 'started job-1' }], details: { id: job, status: 'running' } }
    },
  })
  pi.on('agent_settled', () => {
    if (!job || process.env.HOLD_JOB) return
    const id = job
    job = undefined
    setTimeout(() => pi.sendMessage({ customType: 'job', content: id + ' ended: passed', display: true, details: { receipts: [id + '/result.json'] } }, { triggerTurn: true }), 400)
  })

  // An extension that compacts after a capture, as a note-keeping extension does: it cancels the threshold compactions
  // until a capture was asked for and the run settled, compacts then, and resumes the interrupted work after the
  // compaction (unless NO_RESUME). /t-capture asks for a capture while the session waits, as such an extension does
  // before the cache of the last request ends: no work waits to resume after its compaction.
  let phase: 'idle' | 'capturing' | 'compacting' = 'idle'
  let resume = false
  pi.registerCommand('t-capture', {
    description: 'Capture, then compact',
    handler: async () => {
      phase = 'capturing'
      resume = false
      pi.sendUserMessage('capture before the compaction.', { deliverAs: 'followUp' })
    },
  })
  pi.on('session_before_compact', event => {
    if (!process.env.CAPTURE || event.reason !== 'threshold' || phase === 'compacting') return
    if (phase === 'idle') setTimeout(() => pi.sendUserMessage('capture before the compaction. Then stop.', { deliverAs: 'steer' }))
    phase = 'capturing'
    resume = !process.env.NO_RESUME
    return { cancel: true }
  })
  pi.on('agent_settled', (event, ctx) => {
    if (phase !== 'capturing' || event.aborted) return
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === 'message')
    if (last?.type === 'message' && last.message.role === 'assistant' && last.message.stopReason === 'error') {
      phase = 'idle'
      return
    }
    if (!ctx.sessionManager.getBranch().some(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes('capture before the compaction'))) return
    phase = 'compacting'
    ctx.compact({
      onComplete: () => {
        phase = 'idle'
        process.env.CAPTURE = ''
        if (resume) pi.sendMessage({ customType: 'resume', content: 'Resume the work that the capture interrupted.', display: true }, { triggerTurn: true, deliverAs: 'followUp' })
      },
    })
  })
}
