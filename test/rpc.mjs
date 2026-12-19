// A minimal client of "pi --mode rpc": commands in, events out, strict JSONL framing.
import { spawn } from 'node:child_process'

export class Rpc {
  events = []
  #waiting = []
  #pending = new Map()
  #n = 0
  #buffer = ''

  constructor(args, options) {
    this.child = spawn('pi', ['--mode', 'rpc', ...args], { stdio: ['pipe', 'pipe', 'pipe'], ...options })
    this.stderr = ''
    this.child.stderr.on('data', d => (this.stderr += d))
    this.child.stdout.on('data', chunk => {
      this.#buffer += chunk
      let at
      while ((at = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, at).replace(/\r$/, '')
        this.#buffer = this.#buffer.slice(at + 1)
        if (line) this.#record(JSON.parse(line))
      }
    })
    this.exited = new Promise(done => this.child.on('exit', done))
  }

  #record(record) {
    if (record.type === 'response' && this.#pending.has(record.id)) return this.#pending.get(record.id)(record)
    record.at = Date.now()
    this.events.push(record)
    this.#waiting = this.#waiting.filter(w => !w(record))
  }

  send(command) {
    const id = 'c' + ++this.#n
    this.child.stdin.write(JSON.stringify({ id, ...command }) + '\n')
    return new Promise(done => this.#pending.set(id, done))
  }

  // Resolves with the first event, already seen or still to come, that the test accepts.
  waitFor(test, ms = 30_000) {
    const seen = this.events.find(test)
    if (seen) return Promise.resolve(seen)
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('no event in ' + ms + ' ms. Stderr: ' + this.stderr.slice(-800))), ms)
      this.#waiting.push(record => test(record) && (clearTimeout(timer), done(record), true))
    })
  }

  // The number of agent_settled events so far, to wait for the next one.
  settled = () => this.events.filter(e => e.type === 'agent_settled').length
  waitSettled = (count, ms) => this.waitFor(() => this.settled() > count, ms)

  async close() {
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill(), 10_000)
    await this.exited
    clearTimeout(timer)
  }
}
