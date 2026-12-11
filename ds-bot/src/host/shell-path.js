import { userInfo } from 'node:os'
import { basename, delimiter } from 'node:path'

export const LOGIN_PATH_START = '__DSB_PATH_START__'
export const LOGIN_PATH_END = '__DSB_PATH_END__'

export function resolveLoginShell(env = process.env, { getUserInfo = userInfo } = {}) {
  if (typeof env?.SHELL === 'string' && env.SHELL.trim() !== '') return env.SHELL.trim()
  try {
    const shell = getUserInfo()?.shell
    if (typeof shell === 'string' && shell.trim() !== '') return shell.trim()
  } catch { /* a container may not have a passwd entry */ }
  return '/bin/sh'
}

// Fish expands PATH as a list. POSIX shells can print the exported value.
export function loginPathCommand(shell) {
  const printPath = basename(shell) === 'fish' ? 'string join : -- $PATH' : '/usr/bin/printenv PATH'
  return `echo ${LOGIN_PATH_START}; ${printPath}; echo; echo ${LOGIN_PATH_END}`
}

// Discard startup output and any earlier copy of the start marker.
export function extractLoginPathSlice(raw) {
  const text = String(raw ?? '')
  const start = text.lastIndexOf(LOGIN_PATH_START)
  if (start === -1) return null
  const rest = text.slice(start + LOGIN_PATH_START.length)
  const end = rest.indexOf(LOGIN_PATH_END)
  return end === -1 ? null : rest.slice(0, end)
}

export function parseLoginPathOutput(text, { delim = delimiter, max = 128 } = {}) {
  const slice = extractLoginPathSlice(text)
  if (slice === null) return []
  const outputLine = slice.replace(/^[\r\n]+|[\r\n]+$/g, '')
  return [...new Set(
    outputLine
      .split(delim)
      .filter(entry => (entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry))
        && !entry.includes('\r') && !entry.includes('\n') && !entry.includes('\0')),
  )].slice(0, max)
}
