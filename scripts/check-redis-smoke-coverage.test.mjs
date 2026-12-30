import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkCoverage, newestShardDirs } from './check-redis-smoke-coverage.mjs'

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

test('takes the newest attempt of each shard, whichever attempt that is', () => {
  const names = ['flake-report-7-1-shard-1', 'flake-report-7-10-shard-2', 'flake-report-7-9-shard-2', 'flake-report-classification-7-1']
  assert.deepEqual(newestShardDirs(names), ['flake-report-7-1-shard-1', 'flake-report-7-10-shard-2'])
})

test('reads the shards left from an earlier attempt when only this check is run again', () => {
  const { REDIS_SMOKE_CATEGORIES } = createRequire(import.meta.url)('../packages/api/src/test/redis-smoke-sentinel.js')
  const root = mkdtempSync(path.join(tmpdir(), 'redis-smoke-coverage-'))
  const add = (attempt, shard, categories) => {
    const dir = path.join(root, `flake-report-7-${attempt}-shard-${shard}`)
    mkdirSync(dir)
    writeFileSync(path.join(dir, `crowi-redis-smoke-coverage.7-${attempt}.json`), JSON.stringify({ categories }))
  }
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('./check-redis-smoke-coverage.mjs', import.meta.url)), '2', root], { encoding: 'utf8' })
  try {
    add(1, 1, REDIS_SMOKE_CATEGORIES.slice(1))
    assert.match(run().stderr, /each of the 2 shards, found 1/)
    add(1, 2, [])
    assert.equal(run().status, 1)
    add(2, 2, REDIS_SMOKE_CATEGORIES.slice(0, 1))
    assert.deepEqual([run().status, run().stderr], [0, ''])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
