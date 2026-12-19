// A local OpenAI-compatible server that answers with scripted replies, one script for each model id.
import { createServer } from 'node:http'

// A reply: { text } or { tool: [name, args] }, with optional { delay } before it starts, { hang } to never end it,
// { tokens } for the prompt tokens that it reports, { status } for an HTTP error.
export async function fake() {
  const scripts = new Map()
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d))
    req.on('end', async () => {
      const request = JSON.parse(body)
      const reply = scripts.get(request.model)?.shift() ?? { text: 'ok' }
      const last = request.messages.at(-1)
      const entry = { model: request.model, at: Date.now(), messages: request.messages, last: typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content), reply }
      requests.push(entry)
      let closed = false
      res.on('close', () => (closed = true))
      if (reply.wait) await reply.wait
      if (reply.delay) await new Promise(done => setTimeout(done, reply.delay))
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'scripted failure' } }))
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: request.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
      send({ role: 'assistant', content: '' })
      if (reply.hang) return void (await new Promise(done => res.on('close', done)))
      if (reply.tool) send({ tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function', function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] })
      else send({ content: reply.text })
      send({}, reply.tool ? 'tool_calls' : 'stop')
      if (closed) return
      res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: request.model, choices: [], usage: { prompt_tokens: reply.tokens ?? 100, completion_tokens: 20, total_tokens: (reply.tokens ?? 100) + 20 } }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    requests,
    script: (model, ...replies) => scripts.set(model, replies),
    close: () => server.close(),
  }
}

// The text of a request message, whatever its shape.
export const words = m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(b => b.text ?? '').join(''))
