#!/usr/bin/env node
// CI gate for a sharded @crowi/api jest run: each shard's `globalTeardown`
// writes the Redis smoke categories it ran to a coverage file instead of
// failing on its own partial set (see packages/api/src/test/global-teardown.js),
// and this checks that the shards together ran every category.
//
// A re-run of the failed jobs leaves the shards that passed alone, so their
// artifacts keep the number of the attempt they ran in; each shard counts with
// its newest one.
//
// Usage: node scripts/check-redis-smoke-coverage.mjs <expected shard count> <shards root>
// with each artifact downloaded to <shards root>/flake-report-<run id>-<attempt>-shard-<n>.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { REDIS_SMOKE_CATEGORIES } = require('../packages/api/src/test/redis-smoke-sentinel.js')

/** The artifact directory of each shard's newest attempt, in shard order. */
export function newestShardDirs(names) {
  const newest = new Map()
  for (const name of names) {
    const match = /^flake-report-\d+-(\d+)-shard-(\d+)$/.exec(name)
    if (!match) continue
    const attempt = Number(match[1])
    const shard = Number(match[2])
    if (!newest.has(shard) || newest.get(shard).attempt < attempt) newest.set(shard, { attempt, name })
  }
  return [...newest.entries()].sort(([a], [b]) => a - b).map(([, { name }]) => name)
}

function coverageFiles(root) {
  if (!existsSync(root)) return []
  return newestShardDirs(readdirSync(root)).flatMap((dir) =>
    readdirSync(path.join(root, dir))
      .filter((file) => /^crowi-redis-smoke-coverage\..*\.json$/.test(file))
      .map((file) => path.join(root, dir, file)),
  )
}

/** Returns the error to report, or null when the shards together ran every category. */
export function checkCoverage({ expectedShards, files, categories = REDIS_SMOKE_CATEGORIES, read = (file) => readFileSync(file, 'utf8') }) {
  if (files.length !== expectedShards) {
    return `expected a coverage file from each of the ${expectedShards} shards, found ${files.length}`
  }
  const ran = new Set()
  for (const file of files) {
    let parsed
    try {
      parsed = JSON.parse(read(file))
    } catch (err) {
      return `could not read the coverage file ${file}: ${err.message}`
    }
    if (!parsed || !Array.isArray(parsed.categories)) return `the coverage file ${file} has no categories array`
    for (const category of parsed.categories) ran.add(category)
  }
  const missing = categories.filter((category) => !ran.has(category))
  if (missing.length === 0) return null
  return `Redis smoke categories missing in CI (ran ${categories.length - missing.length}/${categories.length} across ${expectedShards} shards): ${missing.join(', ')}`
}

if (import.meta.main) {
  const [expected, root] = process.argv.slice(2)
  const files = coverageFiles(root)
  const error = checkCoverage({ expectedShards: Number(expected), files })
  if (error) {
    process.stderr.write(`[redis-smoke-coverage] ${error}\n`)
    process.exitCode = 1
  } else {
    process.stdout.write(`[redis-smoke-coverage] all ${REDIS_SMOKE_CATEGORIES.length} categories ran across ${files.length} shards\n`)
  }
}
