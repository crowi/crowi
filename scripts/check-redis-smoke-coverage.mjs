#!/usr/bin/env node
// CI gate for a sharded @crowi/api jest run: each shard's `globalTeardown`
// writes the Redis smoke categories it ran to a coverage file instead of
// failing on its own partial set (see packages/api/src/test/global-teardown.js),
// and this checks that the shards together ran every category.
//
// Usage: node scripts/check-redis-smoke-coverage.mjs <expected shard count> <coverage file>...

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { REDIS_SMOKE_CATEGORIES } = require('../packages/api/src/test/redis-smoke-sentinel.js')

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
  const [expected, ...files] = process.argv.slice(2)
  const error = checkCoverage({ expectedShards: Number(expected), files })
  if (error) {
    process.stderr.write(`[redis-smoke-coverage] ${error}\n`)
    process.exitCode = 1
  } else {
    process.stdout.write(`[redis-smoke-coverage] all ${REDIS_SMOKE_CATEGORIES.length} categories ran across ${files.length} shards\n`)
  }
}
