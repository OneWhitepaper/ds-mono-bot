import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openComfyStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'comfyui.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 3000')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version > 1) throw new Error('This ComfyUI workspace requires a newer MoMo version.')
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS workflows (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, request_key TEXT UNIQUE, updated INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS comfy_jobs_updated ON jobs (updated DESC);
      CREATE INDEX IF NOT EXISTS comfy_jobs_status ON jobs (json_extract(data, '$.status'));
      PRAGMA user_version = 1;
      COMMIT;
    `)
    const parse = row => row && JSON.parse(row.data)
    const tables = Object.fromEntries(['settings', 'instances', 'workflows', 'jobs'].map(name => [name, {
      read: db.prepare(`SELECT data FROM ${name} WHERE id = ?`),
      all: db.prepare(name === 'jobs' ? 'SELECT data FROM jobs ORDER BY updated DESC' : `SELECT data FROM ${name} ORDER BY rowid`),
      remove: db.prepare(`DELETE FROM ${name} WHERE id = ?`),
      write: name === 'jobs'
        ? db.prepare('INSERT INTO jobs (id, request_key, updated, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, data = excluded.data')
        : db.prepare(`INSERT INTO ${name} (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`),
    }]))
    const byRequest = db.prepare('SELECT data FROM jobs WHERE request_key = ?')
    const jobsByStatus = db.prepare(`SELECT data FROM jobs
      WHERE json_extract(data, '$.status') IN (SELECT value FROM json_each(?)) ORDER BY updated DESC`)
    const recentJobs = db.prepare('SELECT data FROM jobs ORDER BY updated DESC LIMIT ?')
    const bySource = db.prepare("SELECT data FROM workflows WHERE json_extract(data, '$.instanceId') = ? AND json_extract(data, '$.sourcePath') = ?")
    return {
      get: (table, id) => parse(tables[table].read.get(id)),
      list: table => tables[table].all.all().map(parse),
      delete: (table, id) => tables[table].remove.run(id),
      put(table, value) {
        const json = JSON.stringify(value)
        if (table === 'jobs') tables.jobs.write.run(value.id, value.requestKey ?? null, value.updatedAt, json)
        else tables[table].write.run(value.id, json)
        return value
      },
      createJobs(jobs, trialWorkflow) {
        // A retry must find every variation belonging to the request, or none of them.
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const job of jobs) this.put('jobs', job)
          if (trialWorkflow) this.put('workflows', { ...trialWorkflow, lastTrial: { id: jobs[0].id, status: jobs[0].status } })
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
      byRequest: key => parse(byRequest.get(key)),
      jobsByStatus: statuses => jobsByStatus.all(JSON.stringify(statuses)).map(parse),
      recentJobs: limit => recentJobs.all(limit).map(parse),
      bySource: (instanceId, path) => parse(bySource.get(instanceId, path)),
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}
