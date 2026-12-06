#!/usr/bin/env node
// CI `flake-report` job step: the @crowi/api jest suite runs as several
// shard jobs, each uploading its own producer artifact (manifest + jest
// `--json` output + near-miss JSONL, the same files a single run writes).
// This merges them into the one artifact directory
// `scripts/test-flake-report-consume.mjs` reads, so the consumer keeps
// classifying a single run.
//
// Evidence is never made to look more complete than it is: a missing or
// unverifiable shard, or a shard without its jest output, writes a manifest
// whose jest output is marked missing (the consumer reports that as
// inconclusive), and no usable shard at all writes no manifest (reported as
// source-unavailable). Fail-open like the producer: it always exits 0.
//
// Usage: node scripts/test-flake-report-merge-shards.mjs <shards root> <shard count> <out dir>
// with each shard downloaded to <shards root>/flake-report-<run id>-shard-<n>.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  buildManifest,
  parseManifestJson,
  resolveApiJestOutputPath,
  resolveManifestPath,
  resolveNearMissEventsPath,
  verifyManifestPaths,
  verifyManifestRunId,
} from './flake-report-shared.mjs'

function mergeJestResults(results) {
  const merged = { ...results[0], testResults: results.flatMap((result) => result.testResults) }
  for (const key of Object.keys(results[0])) {
    if (key.startsWith('num') && typeof results[0][key] === 'number') {
      merged[key] = results.reduce((sum, result) => sum + (typeof result[key] === 'number' ? result[key] : 0), 0)
    }
  }
  merged.success = results.every((result) => result.success === true)
  return merged
}

/**
 * `shards` holds one entry per expected shard: null when its artifact is
 * missing, otherwise the raw file contents (null for a file it lacks).
 * Returns the files to write (by basename), or null when no shard is usable,
 * plus the notes to log.
 */
export function mergeShards({ runId, shards, generatedAt }) {
  const notes = []
  const usable = []
  shards.forEach((shard, index) => {
    const label = `shard ${index + 1}`
    if (!shard || shard.manifestRaw === null) {
      notes.push(`${label}: no manifest`)
      return
    }
    const parsed = parseManifestJson(shard.manifestRaw)
    const check = parsed.manifest
      ? [verifyManifestRunId(parsed.manifest, runId), verifyManifestPaths(parsed.manifest, runId)].find((result) => !result.ok)
      : { reason: parsed.error }
    if (check) {
      notes.push(`${label}: ${check.reason}`)
      return
    }
    usable.push({ label, manifest: parsed.manifest, shard })
  })
  if (usable.length === 0) return { files: null, notes }

  const jestResults = []
  let jestComplete = usable.length === shards.length
  for (const { label, manifest, shard } of usable) {
    if (!manifest.apiJest.outputFileWritten || shard.jestRaw === null) {
      notes.push(`${label}: no jest output`)
      jestComplete = false
      continue
    }
    try {
      const json = JSON.parse(shard.jestRaw)
      if (!json || !Array.isArray(json.testResults)) throw new Error('no testResults array')
      jestResults.push(json)
    } catch (err) {
      notes.push(`${label}: unreadable jest output (${err.message})`)
      jestComplete = false
    }
  }
  const nearMissDeclared = usable.filter(({ manifest }) => manifest.nearMiss.eventsFileWritten)
  // A shard whose manifest names near-miss events that did not arrive keeps
  // the merged manifest claiming them with no file, which the consumer
  // reports as unavailable rather than as no retries.
  const nearMissLost = nearMissDeclared.some(({ shard }) => shard.nearMissRaw === null)
  if (nearMissLost) notes.push('a shard declared near-miss events that are missing')
  const nearMissParts = nearMissLost
    ? []
    : nearMissDeclared.map(({ shard }) => shard.nearMissRaw.trimEnd()).filter((part) => part.length > 0)

  const apiJestOutputFile = resolveApiJestOutputPath(runId)
  const nearMissEventsFile = resolveNearMissEventsPath(runId)
  const first = usable[0].manifest.producer
  const files = {
    [path.basename(resolveManifestPath(runId))]: JSON.stringify(
      buildManifest({
        runId,
        generatedAt,
        workflowRunId: first.workflowRunId,
        workflowRunAttempt: first.workflowRunAttempt,
        apiJestOutputFile,
        apiJestOutputFileWritten: jestComplete,
        nearMissEventsFile,
        nearMissEventsFileWritten: nearMissLost || nearMissParts.length > 0,
      }),
      null,
      2,
    ),
  }
  if (jestComplete) files[path.basename(apiJestOutputFile)] = JSON.stringify(mergeJestResults(jestResults))
  if (nearMissParts.length > 0) files[path.basename(nearMissEventsFile)] = `${nearMissParts.join('\n')}\n`
  return { files, notes }
}

function readIfExists(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
}

function main() {
  const [shardsRoot, shardCountArg, outDir] = process.argv.slice(2)
  const runId = process.env.CROWI_TEST_RUN_ID
  const shardCount = Number(shardCountArg)
  if (!runId || !shardsRoot || !outDir || !Number.isInteger(shardCount) || shardCount < 1) {
    process.stderr.write('[flake-report-merge] usage: CROWI_TEST_RUN_ID=<id> test-flake-report-merge-shards.mjs <shards root> <shard count> <out dir>\n')
    return
  }
  try {
    const shards = Array.from({ length: shardCount }, (_, index) => {
      const dir = path.join(shardsRoot, `flake-report-${runId}-shard-${index + 1}`)
      if (!existsSync(dir)) return null
      return {
        manifestRaw: readIfExists(path.join(dir, path.basename(resolveManifestPath(runId)))),
        jestRaw: readIfExists(path.join(dir, path.basename(resolveApiJestOutputPath(runId)))),
        nearMissRaw: readIfExists(path.join(dir, path.basename(resolveNearMissEventsPath(runId)))),
      }
    })
    const { files, notes } = mergeShards({ runId, shards, generatedAt: new Date().toISOString() })
    for (const note of notes) process.stderr.write(`[flake-report-merge] ${note}\n`)
    if (!files) {
      process.stderr.write('[flake-report-merge] no usable shard artifact; writing nothing\n')
      return
    }
    mkdirSync(outDir, { recursive: true })
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(outDir, name), content)
    process.stderr.write(`[flake-report-merge] merged ${shardCount} shards into ${outDir}\n`)
  } catch (err) {
    process.stderr.write(`[flake-report-merge] failed (fail-open): ${err.message}\n`)
  }
}

if (import.meta.main) {
  main()
}
