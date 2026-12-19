import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const uuid = /^[a-f0-9-]{36}$/i

// The adapter can recover tasks launched before this extension was installed. Its run.json
// alone is not a status: even a finished task can still have status "running" there.
export async function activeJobs(dir: string, session: string, known: Set<string>, agentsOnly = false) {
  if (!uuid.test(session)) return []
  const root = join(dir, 'rex-adapter', session)
  if (!existsSync(root)) return []
  const ids = (await readdir(root)).filter(id => uuid.test(id) && !known.has(id))
  const active = await Promise.all(ids.map(async id => {
    const path = join(root, id)
    if (existsSync(join(path, 'exit.json'))) return
    try {
      const run = JSON.parse(await readFile(join(path, 'run.json'), 'utf8'))
      if (run.id !== id || run.owner !== session || run.closed || run.status === 'cancelled' || !['shell', 'agent'].includes(run.kind)) return
      if (agentsOnly && run.kind !== 'agent') return
      const activity = JSON.parse(await readFile(join(path, 'activity.json'), 'utf8'))
      if (activity.task === 'running') return id
    } catch (error) {
      // A runner can be starting or already gone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }))
  return active.filter((id): id is string => id !== undefined)
}
