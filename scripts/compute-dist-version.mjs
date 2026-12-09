#!/usr/bin/env node
// Compute the next Crowi DISTRIBUTION version: the version carried by the git
// tag `v<dist>`, the aggregate GitHub Release and the Docker image tags.
//
// Numbering depends on whether the linked product version (@crowi/api, kept in
// lockstep with @crowi/web / @crowi/api-contract by the changesets `fixed`
// group) is a prerelease:
//
//   - Prerelease (e.g. @crowi/api = 2.0.0-rc.35):
//       base    = release + prerelease CHANNEL (`2.0.0-rc`); the base follows
//                 the changesets pre channel, so alpha → rc flips it.
//       counter = (max existing git tag `v<base>.<n>`) + 1, or 0 if none.
//       → `v<base>.<counter>` (e.g. `v2.0.0-rc.2`).
//     The counter advances on every publishing release, so a plugin-only
//     release during the prerelease still gets a fresh distribution version.
//
//   - Stable (e.g. @crowi/api = 2.0.1):
//       → `v<version>` exactly (`v2.0.1`), no counter. The distribution version
//         IS the product version.
//     The Docker image bundles every @crowi/* package, so a plugin-only change
//     would alter the image without a new product version and the image tag
//     would be reused for different contents. Two checks rule that out instead
//     of a counter: scripts/check-changeset-product-bump.mjs makes a changeset
//     that bumps a published or bundled package also bump @crowi/api, and `--preflight`
//     (below) fails the release before `changeset publish` when `v<version>`
//     already exists but packages are waiting to be published. As a last
//     backstop the default mode exits 1 instead of printing an existing tag.
//
// Usage:
//   node scripts/compute-dist-version.mjs [--out <file>]
//     # version read from packages/api/package.json, tags from git.
//
//   node scripts/compute-dist-version.mjs --base 2.0.0-rc.0 --tags v2.0.0-rc.0,v2.0.0-rc.1
//     # fixture mode: `--base` takes a version (or base) and `--tags` a
//     # comma-separated tag list (no git / no package.json read). Either flag
//     # may be given on its own.
//
//   node scripts/compute-dist-version.mjs --preflight
//     # release.yml, before `changeset publish`: exit 1 when this run would
//     # publish packages but the stable tag `v<version>` already exists (the
//     # product group was not bumped). A no-op for a prerelease version.
//
// Output (stdout): a single line `v<dist-version>`. For GitHub Actions, also
// appends `dist-version=<v...>` to $GITHUB_OUTPUT and writes the value to the
// file named by --out (if given).

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// SINGLE SOURCE OF TRUTH for version/channel parsing. baseFromVersion is
// shared with build-images.mjs + docker.yml so the rule cannot drift.
import { baseFromVersion, parseVersion } from './release-tags.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Max existing distribution counter for a prerelease base, +1. Tags look like
// `v<base>.<counter>`; the base contains `.` and `-`, so it is escaped.
export const counterFromTags = (base, tags) => {
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^v${escaped}\\.(\\d+)$`)
  let max = -1
  for (const tag of tags) {
    const m = re.exec(tag.trim())
    if (m) {
      const n = Number(m[1])
      if (Number.isInteger(n) && n > max) max = n
    }
  }
  return max + 1
}

// The next distribution version for a linked product version (or a bare base)
// given the existing `v*` tags. `conflict` is true only for a stable version
// whose tag already exists.
export const nextDistVersion = (version, tags) => {
  const base = baseFromVersion(version)
  if (parseVersion(version).isPrerelease) {
    return { distVersion: `v${base}.${counterFromTags(base, tags)}`, conflict: false }
  }
  const distVersion = `v${base}`
  return { distVersion, conflict: tags.some((t) => t.trim() === distVersion) }
}

// Decide whether a release run may go on to `changeset publish`. Only a stable
// version whose tag already exists can fail, and only when this run would
// actually publish something: with pending changesets the run opens a Version
// PR instead, and with every package already on npm `changeset publish` is a
// no-op (the normal state of every push after a stable release).
// `listUnpublished` is only called when the answer depends on it.
export const preflight = async ({ version, tags, hasPendingChangesets, listUnpublished }) => {
  const { distVersion, conflict } = nextDistVersion(version, tags)
  if (parseVersion(version).isPrerelease) {
    return { ok: true, message: `prerelease ${version}: the distribution counter picks the next free tag` }
  }
  if (!conflict) return { ok: true, message: `stable ${version}: ${distVersion} is free` }
  if (hasPendingChangesets) {
    return { ok: true, message: `${distVersion} exists, but changesets are pending: this run opens a Version PR` }
  }
  const unpublished = await listUnpublished()
  if (!unpublished.length) {
    return { ok: true, message: `${distVersion} exists and every package is already on npm: nothing to publish` }
  }
  return {
    ok: false,
    message: [
      `${distVersion} already exists, but this run would publish packages without a new distribution version:`,
      ...unpublished.map((p) => `    ${p}`),
      '',
      'The product group (@crowi/api / @crowi/web / @crowi/api-contract) was not bumped, so the release',
      'would ship a changed Docker image under an existing tag. Add a changeset with a patch bump for',
      '`@crowi/api` (the fixed group follows) and merge the Version PR it produces.',
    ].join('\n'),
  }
}

const readApiVersion = () =>
  JSON.parse(readFileSync(path.join(repoRoot, 'packages', 'api', 'package.json'), 'utf8')).version

const readTagsFromGit = (pattern) =>
  execFileSync('git', ['tag', '--list', pattern], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)

const hasPendingChangesetFiles = () =>
  readdirSync(path.join(repoRoot, '.changeset')).some((n) => n.endsWith('.md') && n !== 'README.md')

const npmView = (spec) =>
  execFileSync('npm', ['view', spec, 'version', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Whether `spec` is missing from npm. Only a 404 counts as missing. Any other
// failure (a timeout, a registry 5xx) is retried with a short backoff, since
// this runs on every push after a stable release and one registry hiccup would
// otherwise turn the release workflow red; it aborts once the retries run out
// rather than guessing.
export const isUnpublished = async (spec, { view = npmView, wait = sleep, attempts = 4, backoffMs = 2000 } = {}) => {
  for (let attempt = 1; ; attempt++) {
    try {
      view(spec)
      return false
    } catch (err) {
      if (/E404/.test(`${err.stdout ?? ''}${err.stderr ?? ''}`)) return true
      if (attempt >= attempts) throw new Error(`npm view ${spec} failed after ${attempts} attempts: ${err.message}`)
      await wait(backoffMs * attempt)
    }
  }
}

// Public workspace packages whose local version is not on npm yet — what
// `changeset publish` would publish.
const listUnpublishedOnNpm = async () => {
  const out = []
  for (const root of ['packages', 'apps']) {
    const rootDir = path.join(repoRoot, root)
    if (!existsSync(rootDir)) continue
    for (const dir of readdirSync(rootDir)) {
      const pkgPath = path.join(rootDir, dir, 'package.json')
      if (!existsSync(pkgPath)) continue
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg.private === true || !pkg.name || !pkg.version) continue
      const spec = `${pkg.name}@${pkg.version}`
      if (await isUnpublished(spec)) out.push(spec)
    }
  }
  return out
}

const main = async () => {
  const args = process.argv.slice(2)
  const getOpt = (name, fallback) => {
    const i = args.indexOf(name)
    return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback
  }
  const baseArg = getOpt('--base', null)
  const tagsArg = getOpt('--tags', null)
  const version = baseArg ?? readApiVersion()
  const tags =
    tagsArg !== null
      ? tagsArg
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : readTagsFromGit(parseVersion(version).isPrerelease ? `v${baseFromVersion(version)}.*` : `v${baseFromVersion(version)}`)

  if (args.includes('--preflight')) {
    const result = await preflight({
      version,
      tags,
      hasPendingChangesets: hasPendingChangesetFiles(),
      listUnpublished: listUnpublishedOnNpm,
    })
    if (result.ok) {
      process.stdout.write(`✓ compute-dist-version preflight: ${result.message}\n`)
      return 0
    }
    process.stderr.write(`\n✗ compute-dist-version preflight: ${result.message}\n\n`)
    return 1
  }

  const { distVersion, conflict } = nextDistVersion(version, tags)
  if (conflict) {
    process.stderr.write(
      `\n✗ compute-dist-version: ${distVersion} already exists. A stable release must bump the product group (@crowi/api); refusing to reuse the tag.\n\n`,
    )
    return 1
  }

  process.stdout.write(`${distVersion}\n`)
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `dist-version=${distVersion}\n`)
  }
  const outFile = getOpt('--out', null)
  if (outFile) writeFileSync(outFile, `${distVersion}\n`)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await main())
