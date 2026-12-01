// Expose only non-secret deployment controls; Loader owns applying and saving them.
const TODO = '@deepseek-ai/dsh-tool-todo'
const SUBAGENT = '@deepseek-ai/dsh-tool-subagent-control'
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function valuesOf(moduleName, config) {
  if (moduleName === SUBAGENT) return { interrupt: config?.interrupt !== false }
  return { reminder: {
    enabled: config?.reminder?.enabled === true,
    intervalSteps: config?.reminder?.intervalSteps ?? 64,
    maxReminderChars: config?.reminder?.maxReminderChars ?? 16384,
  } }
}

function rowsOf(loader) {
  if (typeof loader?.entries !== 'function') return []
  const rows = []
  for (const entry of loader.entries()) {
    const visit = (row, path, depth = 0) => {
      if (!plain(row) || depth > 16) return
      const moduleName = row.name
      if (moduleName === TODO || moduleName === SUBAGENT) {
        const values = valuesOf(moduleName, row.config)
        rows.push({ entry, path, row, id: JSON.stringify([entry.id, path]), scope: path.length > 0 ? String(entry.options?.config?.id ?? entry.id) : 'host', moduleName, values, revision: JSON.stringify(values) })
      }
      const children = Array.isArray(row.config?.plugins) ? ['config', 'plugins'] : Array.isArray(row.config) ? ['config'] : null
      if (children !== null) {
        let list = row
        for (const key of children) list = list[key]
        list.forEach((child, index) => visit(child, [...path, ...children, index], depth + 1))
      }
    }
    visit(entry.options, [])
  }
  return rows
}

const viewOf = rows => rows.map(({ id, scope, moduleName, values, revision }) => ({ id, scope, moduleName, values, revision }))

export function installRuntimeOptions(rt) {
  let pending = Promise.resolve()
  const read = () => {
    const loader = rt.ctx.get?.('loader')
    return { available: typeof loader?.entries === 'function', writable: typeof loader?.update === 'function' && rt.readOnly?.() === undefined, items: viewOf(rowsOf(loader)) }
  }
  const mutate = async body => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw refused(reason)
    const loader = rt.ctx.get?.('loader')
    if (typeof loader?.update !== 'function') throw refused('Runtime plugin configuration is unavailable on this host')
    const target = rowsOf(loader).find(item => item.id === body.id)
    if (!target) throw invalid('Choose an available runtime option')
    if (body.expectedRevision !== target.revision) throw stale('Runtime options changed elsewhere; reload and try again')
    if (!plain(body.values)) throw invalid('Runtime option values are required')
    const clean = structuredClone(target.row.config ?? {})
    if (target.moduleName === SUBAGENT) {
      if (Object.keys(body.values).some(key => key !== 'interrupt') || typeof body.values.interrupt !== 'boolean') throw invalid('Interrupt must be a boolean')
      clean.interrupt = body.values.interrupt
    } else {
      const reminder = body.values.reminder
      if (Object.keys(body.values).some(key => key !== 'reminder') || !plain(reminder)
        || Object.keys(reminder).some(key => !['enabled', 'intervalSteps', 'maxReminderChars'].includes(key))
        || typeof reminder.enabled !== 'boolean'
        || !Number.isSafeInteger(reminder.intervalSteps) || reminder.intervalSteps < 1
        || !Number.isSafeInteger(reminder.maxReminderChars) || reminder.maxReminderChars < 1024) {
        throw invalid('Choose a reminder flag, positive step interval and output limit of at least 1024 characters')
      }
      clean.reminder = { ...reminder }
    }
    const previous = target.entry.options.config
    let config = structuredClone(previous ?? {})
    if (target.path.length === 0) config = clean
    else {
      // The first path component names the entry's config; mutate only its selected row.
      let row = { config }
      for (const key of target.path) row = row[key]
      row.config = clean
    }
    await loader.update(target.entry.id, { config })
    rt.publishLocalFeed?.('runtime-options', {})
    return { ...read(), application: 'applied' }
  }
  rt.runtimeOptionsEndpoint = (action, body) => {
    if (action === 'runtime-options') return read()
    const task = pending.then(() => mutate(body))
    pending = task.catch(() => {})
    return task
  }
}
