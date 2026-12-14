#!/usr/bin/env node
// Aggregate per-package CHANGELOG.md entries into a single distribution release
// notes markdown — one Crowi GitHub Release page per dist tag (v<dist-version>)
// that lists every @crowi/* package that bumped in this release together with
// its CHANGELOG entry, grouped by category (linked product / SDK / plugins /
// tooling). RFC: feature-ci-release-automation, follow-on to D3.
//
// Why this exists:
//   `changesets/action` creates a GitHub Release per published package
//   (`@crowi/api@2.0.0-alpha.X` / `@crowi/plugin-aws@…` / …). Useful for
//   bisecting a single package, but the operator-facing question is "what is
//   in this Crowi distribution version?" — and a per-package release tree is
//   not that view. This script feeds an aggregate release attached to the
//   distribution tag (`v<dist>`) so the umbrella tag has narrative parity
//   with the manual v2.0.0-alpha.1 release that preceded the automation.
//
// Detection of "which packages bumped this release":
//   The previous distribution tag is chosen by `previousDistTag` (rule P): among
//   the `v*` tags reachable from the ref, a stable release compares against the
//   highest stable tag and anything else against the highest tag, so main's
//   2.0.x never diffs against an RC of another line. For each
//   packages/<pkg>/CHANGELOG.md and apps/<app>/CHANGELOG.md, every `## <version>`
//   section the file at that tag did not have is listed (rule N); a stable
//   release leaves out the prerelease sections (they were already shipped as
//   RCs). First-ever release (no previous v-tag) falls back to the newest
//   section of every CHANGELOG that exists.
//
//   --previous-of <tag> prints the previous tag (or an empty line) for <tag> and
//   exits without writing notes; the Discord announcement skill uses it.
//
// Output: stdout. Caller pipes to a file and passes that file to
//   `gh release create <dist-tag> --notes-file <file>`.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareVersions, gitEnv, parseVersion } from './release-line-info.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Category buckets, ordered top → bottom in the release notes. Each entry's
// `match` decides where a package falls; `title` is the section heading. The
// linked-product trio is first because it is the bulk of user-visible change;
// `private:true` packages whose CHANGELOG moved (e.g. `@crowi/web`) still go
// here because they ship to users via the Docker image even if they don't
// reach the npm registry.
const CATEGORIES = [
  { key: 'linked', title: 'Crowi core (linked: api / api-contract / web)', match: (name) => ['@crowi/api', '@crowi/api-contract', '@crowi/web'].includes(name) },
  { key: 'sdk', title: 'Plugin SDK', match: (name) => name === '@crowi/plugin-api' },
  { key: 'plugin', title: 'Plugins', match: (name) => name.startsWith('@crowi/plugin-') && name !== '@crowi/plugin-api' },
  { key: 'tooling', title: 'Tooling (CLI / runner)', match: (name) => ['@crowi/admin-cli', '@crowi/cli', '@crowi/runner'].includes(name) },
  { key: 'other', title: 'Other', match: () => true }, // catch-all
]

// Docker images are built from apps/crowi-runner, so its changes ship too.
const CHANGELOG_GLOBS = ['packages/*/CHANGELOG.md', 'apps/*/CHANGELOG.md']

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1]
  }
  return out
}

// git failing is an error, never "no tags": a silent fallback would diff
// against the wrong release and publish wrong notes.
function sh(args, { cwd = REPO_ROOT } = {}) {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/**
 * P-2 / P-3: the previous distribution tag among the tags reachable from the ref.
 * A stable release compares against the highest stable tag when there is one,
 * everything else against the highest tag; tags that are not semver are ignored.
 */
export function pickPreviousDistTag({ currentTag, reachableTags }) {
  const candidates = reachableTags.filter((t) => t !== currentTag && parseVersion(t) !== null)
  if (candidates.length === 0) return null
  const highest = (tags) => tags.reduce((best, t) => (best === null || compareVersions(t, best) > 0 ? t : best), null)
  const isStable = (t) => parseVersion(t).pre.length === 0
  if (parseVersion(currentTag)?.pre.length === 0) {
    const stable = candidates.filter(isStable)
    if (stable.length) return highest(stable)
  }
  return highest(candidates)
}

/** P-1: the `v*` tags merged into `ref` (default HEAD) minus the current tag, then P-2 / P-3. */
export function previousDistTag(currentTag, { ref = 'HEAD', cwd = REPO_ROOT } = {}) {
  const reachableTags = sh(['tag', '--merged', ref, '--list', 'v*'], { cwd }).split('\n').filter(Boolean)
  return pickPreviousDistTag({ currentTag, reachableTags })
}

/** CHANGELOG.md files (absolute) that differ between `prev` and HEAD. */
export function changedChangelogs(prev, { cwd = REPO_ROOT } = {}) {
  const out = sh(['diff', '--name-only', prev, 'HEAD', '--', ...CHANGELOG_GLOBS], { cwd })
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => path.resolve(cwd, p))
}

/** Every CHANGELOG.md that exists under packages/ and apps/ — the first-release fallback. */
export function allChangelogs({ cwd = REPO_ROOT } = {}) {
  const out = []
  for (const group of ['packages', 'apps']) {
    const dir = path.join(cwd, group)
    if (!fs.existsSync(dir)) continue
    for (const d of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, d, 'CHANGELOG.md')
      if (fs.existsSync(file)) out.push(file)
    }
  }
  return out
}

/**
 * The `## <version>` sections of a CHANGELOG text, in file order, as
 * `{ version, body }` (body: everything up to the next `## ` heading, trailing
 * blank lines trimmed).
 */
export function parseSections(text) {
  const lines = text.split('\n')
  const sections = []
  let i = 0
  while (i < lines.length) {
    if (!/^## \S/.test(lines[i])) {
      i++
      continue
    }
    const version = lines[i].replace(/^##\s+/, '').trim()
    i++
    const body = []
    while (i < lines.length && !/^## \S/.test(lines[i])) {
      body.push(lines[i])
      i++
    }
    while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
    sections.push({ version, body: body.join('\n') })
  }
  return sections
}

/**
 * Read a CHANGELOG.md and return the FIRST `## <version>` section: the version
 * string and its body. Returns `null` when the file has no version section yet —
 * this is what changesets-generated CHANGELOGs look like after
 * `pnpm changeset init` but before any release.
 */
export function readLatestChangelogSection(file) {
  return parseSections(fs.readFileSync(file, 'utf8'))[0] ?? null
}

/** N-1 / N-2: the sections of `file` the previous tag's copy did not have, minus prerelease sections for a stable release. */
export function newSections(file, { prev, currentTag, cwd = REPO_ROOT }) {
  const current = parseSections(fs.readFileSync(file, 'utf8'))
  const rel = path.relative(cwd, file)
  let before = ''
  try {
    before = sh(['show', `${prev}:${rel}`], { cwd })
  } catch {
    // the file did not exist at the previous tag
  }
  const had = new Set(parseSections(before).map((s) => s.version))
  const stable = parseVersion(currentTag)?.pre.length === 0
  return current.filter((s) => !had.has(s.version) && !(stable && (parseVersion(s.version)?.pre.length ?? 0) > 0))
}

/** Read `name` from the sibling package.json of a CHANGELOG. */
function packageNameFor(changelogPath) {
  const pkgJsonPath = path.join(path.dirname(changelogPath), 'package.json')
  if (!fs.existsSync(pkgJsonPath)) return null
  return JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).name ?? null
}

function classify(name) {
  for (const cat of CATEGORIES) if (cat.match(name)) return cat.key
  return 'other' // unreachable thanks to the catch-all but kept for clarity
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const cwd = args.root ? path.resolve(args.root) : REPO_ROOT // --root: a checkout other than this one (tests)
  if (args['previous-of']) {
    const tag = args['previous-of']
    process.stdout.write(`${previousDistTag(tag, { ref: tag, cwd }) ?? ''}\n`)
    return
  }
  const distTag = args['dist-version']
  if (!distTag) {
    console.error('aggregate-release-notes: --dist-version <vX.Y.Z-channel.N> is required')
    process.exit(1)
  }

  const prev = previousDistTag(distTag, { cwd })
  const candidates = prev ? changedChangelogs(prev, { cwd }) : allChangelogs({ cwd })

  // Group changed packages by category, preserving sort within a category.
  const byCategory = new Map(CATEGORIES.map((c) => [c.key, []]))
  for (const file of candidates) {
    const name = packageNameFor(file)
    if (!name) continue
    const sections = prev ? newSections(file, { prev, currentTag: distTag, cwd }) : [readLatestChangelogSection(file)].filter(Boolean)
    const cat = classify(name)
    for (const section of sections) byCategory.get(cat).push({ name, ...section })
  }
  for (const [, list] of byCategory) list.sort((a, b) => a.name.localeCompare(b.name))

  // Render. The empty header section is on purpose — a human can edit the
  // release after creation to add a narrative paragraph above the auto-list.
  const out = []
  out.push(`# Crowi ${distTag}`)
  out.push('')
  out.push(`Distribution release covering the bundled \`@crowi/*\` package versions below.`)
  if (prev) {
    out.push(`Previous distribution: [\`${prev}\`](https://github.com/crowi/crowi/releases/tag/${prev}).`)
  } else {
    out.push('(First distribution release — no previous tag to diff against.)')
  }
  out.push('')

  let anySection = false
  for (const cat of CATEGORIES) {
    const list = byCategory.get(cat.key)
    if (list.length === 0) continue
    anySection = true
    out.push(`## ${cat.title}`)
    out.push('')
    for (const { name, version, body } of list) {
      out.push(`### \`${name}\` ${version}`)
      out.push('')
      out.push(body || '_(no changeset summary)_')
      out.push('')
    }
  }

  if (!anySection) {
    // Defensive: a release that changed no CHANGELOGs (dependency-only image
    // rebuild) still needs SOME body so the release page is not blank.
    out.push('_No package CHANGELOG entries changed in this distribution. The bundled Docker images may still differ from the previous release (dependency rebuild, ES image refresh, etc.)._')
    out.push('')
  }

  process.stdout.write(out.join('\n'))
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) main()
