import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { it as test } from 'node:test'

export const it = Object.assign((...args) => test(...args), {
  each: rows => (name, run) => rows.forEach((row, index) => test(`${name} [${index + 1}]`, () => run(...(Array.isArray(row) ? row : [row])))),
})

// Preserve upstream behavioral assertions while running them with node:test.
const asymmetric = Symbol('workflow assertion')
function matches(actual, expected, partial = false) {
  if (expected?.[asymmetric]) return expected[asymmetric](actual)
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value, index) => matches(actual[index], value, partial))
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return false
    if (!partial && Object.keys(actual).length !== Object.keys(expected).length) return false
    return Object.keys(expected).every(key => Object.hasOwn(actual, key) && matches(actual[key], expected[key], partial))
  }
  return isDeepStrictEqual(actual, expected)
}

export function expect(actual, negate = false) {
  const check = result => assert.equal(Boolean(result), !negate)
  return {
    get not() { return expect(actual, !negate) },
    toBe(expected) { check(Object.is(actual, expected)) },
    toEqual(expected) { check(matches(actual, expected)) },
    toMatchObject(expected) { check(matches(actual, expected, true)) },
    toBeNull() { check(actual === null) },
    toBeUndefined() { check(actual === undefined) },
    toContain(expected) { check(actual.includes(expected)) },
    toHaveLength(expected) { check(actual.length === expected) },
    toMatch(expected) { check(expected.test(actual)) },
    toHaveProperty(path) {
      let value = actual
      const parts = Array.isArray(path) ? path : path.split('.')
      for (const part of parts) {
        if (value == null || !Object.hasOwn(Object(value), part)) return check(false)
        value = value[part]
      }
      check(true)
    },
  }
}
expect.stringContaining = part => ({ [asymmetric]: actual => typeof actual === 'string' && actual.includes(part) })
expect.arrayContaining = values => ({ [asymmetric]: actual => Array.isArray(actual) && values.every(value => actual.some(one => matches(one, value))) })
