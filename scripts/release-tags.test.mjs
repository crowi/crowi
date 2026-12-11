import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { imageRefsFor, tagsFor, unstableImageRefsFor, unstableTagsFor } from './release-tags.mjs'

const SCRIPT = fileURLToPath(new URL('./release-tags.mjs', import.meta.url))
const SHA = '980edb028c1f2a3b4d5e6f708192a3b4c5d6e7f8'

test('a prerelease tags the exact version and its channel, never latest', () => {
  assert.deepEqual(tagsFor('v2.0.0-alpha.28', 'full'), ['2.0.0-alpha.28', 'alpha'])
  assert.deepEqual(tagsFor('v2.0.0-alpha.28', 'slim'), ['2.0.0-alpha.28-slim', 'alpha-slim'])
})

test('a stable version moves latest', () => {
  assert.deepEqual(tagsFor('v2.0.1', 'full'), ['2.0.1', 'latest'])
  assert.deepEqual(tagsFor('v2.0.1', 'slim'), ['2.0.1-slim', 'latest-slim'])
})

test('an unstable build tags the moving unstable tag and the short sha', () => {
  assert.deepEqual(unstableTagsFor(SHA, 'full'), ['unstable', 'unstable-980edb0'])
  assert.deepEqual(unstableTagsFor(SHA, 'slim'), ['unstable-slim', 'unstable-980edb0-slim'])
  assert.deepEqual(unstableImageRefsFor('crowi/crowi-web', SHA, 'full'), [
    'crowi/crowi-web:unstable',
    'crowi/crowi-web:unstable-980edb0',
  ])
})

test('unstable tags never overlap a release tag', () => {
  const release = new Set([...tagsFor('v2.0.0-alpha.28', 'full'), ...tagsFor('v2.0.1', 'full')])
  for (const t of unstableTagsFor(SHA, 'full')) assert.equal(release.has(t), false, t)
})

test('an unstable build rejects anything that is not a commit sha', () => {
  assert.throws(() => unstableTagsFor('main', 'full'), /invalid commit sha/)
  assert.throws(() => unstableTagsFor('', 'full'), /invalid commit sha/)
})

test('the CLI prints release refs or unstable refs, and needs exactly one of them', () => {
  const run = (...args) => execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8' })
  assert.equal(
    run('--image', 'crowi/crowi', '--dist-version', 'v2.0.0-alpha.28', '--variant', 'slim'),
    `${imageRefsFor('crowi/crowi', 'v2.0.0-alpha.28', 'slim').join('\n')}\n`,
  )
  assert.equal(
    run('--image', 'crowi/crowi', '--unstable-sha', SHA, '--variant', 'full'),
    'crowi/crowi:unstable\ncrowi/crowi:unstable-980edb0\n',
  )
  assert.throws(() => run('--image', 'crowi/crowi', '--variant', 'full'), { status: 1 })
  assert.throws(() => run('--dist-version', 'v2.0.0-alpha.28', '--unstable-sha', SHA), { status: 1 })
})

test('a moving tag goes only to the newest version of its kind among the existing tags', () => {
  assert.deepEqual(tagsFor('v2.0.1', 'full', ['v2.0.2', 'v2.0.1']), ['2.0.1'])
  assert.deepEqual(tagsFor('v2.0.2', 'full', ['v2.0.2', 'v2.0.1']), ['2.0.2', 'latest'])
  assert.deepEqual(tagsFor('v2.0.1', 'full', ['v2.0.0']), ['2.0.1', 'latest'], 'the version itself need not be in the list')
  assert.deepEqual(tagsFor('v2.0.1', 'slim', []), ['2.0.1-slim', 'latest-slim'])
  assert.deepEqual(tagsFor('v2.1.0-rc.3', 'full', ['v2.1.0-rc.3', 'v2.0.0-rc.36', 'v2.0.1']), ['2.1.0-rc.3', 'rc'])
  assert.deepEqual(tagsFor('v2.1.0-rc.3', 'slim', ['v2.1.0-rc.3']), ['2.1.0-rc.3-slim', 'rc-slim'])
  assert.deepEqual(tagsFor('v2.1.0-rc.2', 'full', ['v2.1.0-rc.3', 'v2.1.0-rc.2']), ['2.1.0-rc.2'])
  assert.deepEqual(tagsFor('v2.1.0-rc.10', 'full', ['v2.1.0-rc.9', 'v2.1.0-rc.10']), ['2.1.0-rc.10', 'rc'])
  assert.deepEqual(tagsFor('v2.0.0-alpha.2', 'full', ['v2.0.0-rc.1', 'v2.0.0-alpha.2']), ['2.0.0-alpha.2', 'alpha'], 'channels are compared separately')
  assert.deepEqual(tagsFor('v2.1.0', 'full', ['v2.1.0-rc.4', 'v2.0.9', 'v2.1.0']), ['2.1.0', 'latest'], 'a prerelease is not a competitor for latest')
})

test('tags that are not semver never break the comparison', () => {
  assert.deepEqual(tagsFor('v2.0.1', 'full', ['v1.7.9', 'v1', 'latest-build', 'v2.0.1', '']), ['2.0.1', 'latest'])
  assert.deepEqual(tagsFor('v2.0.1', 'full', ['v1.7.9', 'vNext', 'v2.0.2']), ['2.0.1'])
})

test('the CLI hands the existing tags through to the refs', () => {
  const run = (...args) => execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8' })
  const base = ['--image', 'crowi/crowi', '--dist-version', 'v2.0.1', '--variant', 'full']
  assert.equal(run(...base, '--existing-tags', 'v2.0.2,v2.0.1'), 'crowi/crowi:2.0.1\n')
  assert.equal(run(...base), 'crowi/crowi:2.0.1\ncrowi/crowi:latest\n')
  assert.equal(run(...base, '--existing-tags', 'v2.0.1'), 'crowi/crowi:2.0.1\ncrowi/crowi:latest\n')
})

test('--existing-tags-from-git reads the v* tags of the current repository', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-tags-'))
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' })
  try {
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init')
    git('tag', 'v2.0.2')
    const out = execFileSync('node', [SCRIPT, '--image', 'crowi/crowi', '--dist-version', 'v2.0.1', '--variant', 'full', '--existing-tags-from-git'], { cwd: dir, env, encoding: 'utf8' })
    assert.equal(out, 'crowi/crowi:2.0.1\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the rule is taken from main\'s copy of the script, not from the tree being rebuilt', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'release-tags-main-')))
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' })
  try {
    git('init', '-q', '-b', 'main')
    mkdirSync(path.join(dir, 'scripts'))
    copyFileSync(SCRIPT, path.join(dir, 'scripts/release-tags.mjs'))
    git('add', '-A')
    git('commit', '-q', '-m', 'main has the rule')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    // The tree of the old version being rebuilt carries a copy without the rule.
    writeFileSync(path.join(dir, 'scripts/release-tags.mjs'), "console.log('crowi/crowi:2.0.1\\ncrowi/crowi:latest')\n")
    const old = execFileSync('node', ['scripts/release-tags.mjs'], { cwd: dir, env, encoding: 'utf8' })
    assert.match(old, /latest/, 'the old copy would move latest')
    const mainCopy = path.join(dir, 'main-release-tags.mjs')
    writeFileSync(mainCopy, git('show', 'origin/main:scripts/release-tags.mjs'))
    git('tag', 'v2.0.2')
    const out = execFileSync('node', [mainCopy, '--image', 'crowi/crowi', '--dist-version', 'v2.0.1', '--variant', 'full', '--existing-tags-from-git'], { cwd: dir, env, encoding: 'utf8' })
    assert.equal(out, 'crowi/crowi:2.0.1\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
