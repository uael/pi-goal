// Extensions that the tests load next to the goal, to do what a person or another extension does.
import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export default function (pi: ExtensionAPI) {
  // /reload, as in the TUI.
  pi.registerCommand('t-reload', { description: 'Reload', handler: async (_, ctx) => void (await ctx.reload()) })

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

  // An extension that compacts after a capture, as a note-keeping extension does: it cancels the threshold compactions
  // until a capture was asked for and the run settled, compacts then, and resumes the interrupted work after the
  // compaction (unless NO_RESUME).
  let phase: 'idle' | 'capturing' | 'compacting' = 'idle'
  pi.on('session_before_compact', event => {
    if (!process.env.CAPTURE || event.reason !== 'threshold' || phase === 'compacting') return
    if (phase === 'idle') setTimeout(() => pi.sendUserMessage('capture before the compaction. Then stop.', { deliverAs: 'steer' }))
    phase = 'capturing'
    return { cancel: true }
  })
  pi.on('agent_settled', (event, ctx) => {
    if (phase !== 'capturing' || event.aborted) return
    if (!ctx.sessionManager.getBranch().some(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes('capture before the compaction'))) return
    phase = 'compacting'
    ctx.compact({
      onComplete: () => {
        phase = 'idle'
        process.env.CAPTURE = ''
        if (!process.env.NO_RESUME) pi.sendMessage({ customType: 'resume', content: 'Resume the work that the capture interrupted.', display: true }, { triggerTurn: true, deliverAs: 'followUp' })
      },
    })
  })
}
