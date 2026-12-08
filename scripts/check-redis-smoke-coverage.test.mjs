import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkCoverage } from './check-redis-smoke-coverage.mjs'

const categories = ['a', 'b', 'c']
const reader = (contents) => (file) => {
  if (!(file in contents)) throw new Error('ENOENT')
  return contents[file]
}

test('passes when the shards together ran every category', () => {
  const read = reader({ one: '{"categories":["a"]}', two: '{"categories":["b","c"]}' })
  assert.equal(checkCoverage({ expectedShards: 2, files: ['one', 'two'], categories, read }), null)
})

test('names the categories no shard ran', () => {
  const read = reader({ one: '{"categories":["a"]}', two: '{"categories":["a"]}' })
  assert.match(checkCoverage({ expectedShards: 2, files: ['one', 'two'], categories, read }), /ran 1\/3 .*: b, c$/)
})

test('fails when a shard left no coverage file', () => {
  const read = reader({ one: '{"categories":["a","b","c"]}' })
  assert.match(checkCoverage({ expectedShards: 2, files: ['one'], categories, read }), /each of the 2 shards, found 1/)
})

test('fails on an unreadable or malformed file', () => {
  assert.match(checkCoverage({ expectedShards: 1, files: ['x'], categories, read: reader({}) }), /could not read/)
  assert.match(checkCoverage({ expectedShards: 1, files: ['x'], categories, read: reader({ x: '{}' }) }), /no categories array/)
})
