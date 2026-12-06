import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

import { buildManifest, resolveApiJestOutputPath, resolveManifestPath, resolveNearMissEventsPath } from './flake-report-shared.mjs'
import { mergeShards } from './test-flake-report-merge-shards.mjs'

const runId = '123-1'
const manifestName = path.basename(resolveManifestPath(runId))
const jestName = path.basename(resolveApiJestOutputPath(runId))
const nearMissName = path.basename(resolveNearMissEventsPath(runId))

function shard({
  jest = { success: true, numFailedTests: 0, numTotalTests: 1, testResults: [{ name: 'a', status: 'passed' }] },
  nearMiss = null,
  nearMissDeclared = nearMiss !== null,
  manifestRunId = runId,
} = {}) {
  const manifest = buildManifest({
    runId: manifestRunId,
    generatedAt: 'then',
    workflowRunId: '123',
    workflowRunAttempt: '1',
    apiJestOutputFile: resolveApiJestOutputPath(manifestRunId),
    apiJestOutputFileWritten: jest !== null,
    nearMissEventsFile: resolveNearMissEventsPath(manifestRunId),
    nearMissEventsFileWritten: nearMissDeclared,
  })
  return { manifestRaw: JSON.stringify(manifest), jestRaw: jest === null ? null : JSON.stringify(jest), nearMissRaw: nearMiss }
}

test('concatenates every shard into one complete artifact', () => {
  const { files } = mergeShards({
    runId,
    generatedAt: 'now',
    shards: [
      shard({ nearMiss: '{"file":"a"}\n' }),
      shard({ jest: { success: false, numFailedTests: 2, numTotalTests: 5, testResults: [{ name: 'b', status: 'failed' }] }, nearMiss: '{"file":"b"}\n' }),
    ],
  })
  const manifest = JSON.parse(files[manifestName])
  assert.equal(manifest.runId, runId)
  assert.equal(manifest.apiJest.outputFileWritten, true)
  assert.equal(manifest.nearMiss.eventsFileWritten, true)
  const jest = JSON.parse(files[jestName])
  assert.deepEqual(jest.testResults.map((result) => result.name), ['a', 'b'])
  assert.equal(jest.numFailedTests, 2)
  assert.equal(jest.numTotalTests, 6)
  assert.equal(jest.success, false)
  assert.equal(files[nearMissName], '{"file":"a"}\n{"file":"b"}\n')
})

test('marks the jest output missing when a shard artifact is missing', () => {
  const { files, notes } = mergeShards({ runId, generatedAt: 'now', shards: [shard(), null] })
  assert.equal(JSON.parse(files[manifestName]).apiJest.outputFileWritten, false)
  assert.equal(files[jestName], undefined)
  assert.match(notes.join('\n'), /shard 2: no manifest/)
})

test('marks the jest output missing when a shard wrote none', () => {
  const { files } = mergeShards({ runId, generatedAt: 'now', shards: [shard(), shard({ jest: null })] })
  assert.equal(JSON.parse(files[manifestName]).apiJest.outputFileWritten, false)
  assert.equal(JSON.parse(files[manifestName]).nearMiss.eventsFileWritten, false)
})

test('rejects a shard from another run', () => {
  const { files, notes } = mergeShards({ runId, generatedAt: 'now', shards: [shard(), shard({ manifestRunId: '999-1' })] })
  assert.equal(JSON.parse(files[manifestName]).apiJest.outputFileWritten, false)
  assert.match(notes.join('\n'), /shard 2: manifest runId/)
})

test('writes nothing when no shard is usable', () => {
  assert.equal(mergeShards({ runId, generatedAt: 'now', shards: [null, { manifestRaw: 'not json', jestRaw: null, nearMissRaw: null }] }).files, null)
})

test('keeps near-miss events a shard declared but did not deliver reported as missing', () => {
  const { files } = mergeShards({ runId, generatedAt: 'now', shards: [shard({ nearMiss: '{"file":"a"}\n' }), shard({ nearMissDeclared: true })] })
  assert.equal(JSON.parse(files[manifestName]).nearMiss.eventsFileWritten, true)
  assert.equal(files[nearMissName], undefined)
})
