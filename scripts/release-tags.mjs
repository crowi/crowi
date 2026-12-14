#!/usr/bin/env node
// SINGLE SOURCE OF TRUTH for Crowi distribution version parsing + Docker image
// tag rules. RFC: feature-ci-release-automation D3.
//
// Three places used to (or would) re-derive these rules and could drift:
//   - scripts/build-images.mjs   (local/manual full+slim build)
//   - scripts/compute-dist-version.mjs (release.yml: next distribution version)
//   - .github/workflows/docker.yml (CI multi-arch build+push)
// They now all import the pure functions here so the rule lives in ONE file.
//
// Tagging scheme (A) — like the node / postgres official images:
//   - The DEFAULT variant (full) carries NO suffix; the slim variant gets `-slim`.
//   - The image version is the Crowi DISTRIBUTION version: a per-channel
//     counter during a prerelease (`2.0.0-rc.2`), and exactly the product
//     version (@crowi/api) once stable (`2.0.1`) — see compute-dist-version.mjs.
//   - Prerelease versions (e.g. 2.0.0-alpha.2) tag the exact version plus a
//     moving CHANNEL tag (`alpha`); they do NOT move `latest` (a bare
//     `docker pull crowi` must keep meaning "latest stable").
//   - Stable versions (e.g. 2.0.0) tag the exact version plus `latest`.
//   - A moving tag is only given to the version that is newest of its kind
//     among the existing `v*` distribution tags (`latest`: the highest stable,
//     a channel: the highest version of that channel). Rebuilding an older
//     version (an image that a cancelled run never pushed) therefore tags only
//     its own version and never moves `latest` or the channel backwards. When
//     the caller passes no list of existing tags the moving tag is always given.
//   - No minor tag (`2.0`) exists.
//
// This file has no static imports on purpose: docker.yml runs main's copy of it
// (`git show origin/main:scripts/release-tags.mjs`) while building an older
// version, so the tag rule always comes from main and not from that tree.
//
// So for distribution version v2.0.0-alpha.2:
//   full → crowi:2.0.0-alpha.2       , crowi:alpha
//   slim → crowi:2.0.0-alpha.2-slim  , crowi:alpha-slim
// For stable v2.0.1:
//   full → crowi:2.0.1               , crowi:latest
//   slim → crowi:2.0.1-slim          , crowi:latest-slim

// Strip a leading `v` from a tag/version string. The distribution version is
// carried as a git tag `v<dist>`; image tags use the bare `<dist>`.
export const stripV = (version) => (version.startsWith('v') ? version.slice(1) : version)

// Parse a full version (`2.0.0-alpha.2`, with or without a leading `v`) into its
// release part and prerelease channel. `2.0.0-alpha.2` → { release: '2.0.0',
// channel: 'alpha', isPrerelease: true }; `2.0.0` → { release: '2.0.0',
// channel: null, isPrerelease: false }. A distribution version has the same
// shape, so it parses the same way.
export const parseVersion = (version) => {
  const bare = stripV(version)
  const dash = bare.indexOf('-')
  if (dash === -1) return { release: bare, channel: null, isPrerelease: false }
  return {
    release: bare.slice(0, dash),
    // channel = the prerelease identifier without the numeric suffix: `alpha.2` → `alpha`.
    channel: bare.slice(dash + 1).split('.')[0],
    isPrerelease: true,
  }
}

// The distribution "base" used by compute-dist-version.mjs: major.minor.patch is
// kept verbatim; a prerelease keeps only its CHANNEL identifier (drops the
// trailing numeric counter). `2.0.0-alpha.1` → `2.0.0-alpha`, `2.1.0-beta.3` →
// `2.1.0-beta`, `2.0.0` → `2.0.0`.
export const baseFromVersion = (version) => {
  const { release, channel, isPrerelease } = parseVersion(version)
  return isPrerelease ? `${release}-${channel}` : release
}

// A tag read as semver, or null when it is not one (v1-era tags, `v2`, ...).
const semverOf = (tag) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(tag.trim())
  if (!m) return null
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] === undefined ? [] : m[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id)),
  }
}

// semver order: a prerelease is below the release of the same core; numeric
// identifiers compare as numbers and are below alphanumeric ones.
export const compareSemver = (a, b) => {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

// The moving tags (without the variant suffix) for a distribution version:
//   - prerelease → the channel (`alpha`); latest is NOT moved.
//   - stable     → `latest`.
// With `existingTags` (the repository's `v*` tags) the tag is only given when
// this version is the newest of its kind, this version's own tag included.
export const movingTags = (version, existingTags) => {
  const { channel, isPrerelease } = parseVersion(version)
  const moving = isPrerelease ? [channel] : ['latest']
  if (existingTags === undefined) return moving
  const self = semverOf(version)
  if (!self) return moving
  const sameKind = (v) => (isPrerelease ? v.pre.length > 0 && v.pre[0] === channel : v.pre.length === 0)
  const newest = existingTags
    .map(semverOf)
    .filter((v) => v !== null && sameKind(v))
    .every((v) => compareSemver(self, v) >= 0)
  return newest ? moving : []
}

// All image tags for one variant of a distribution version.
//   - variant 'full' → no suffix; variant 'slim' → `-slim` on every tag.
//   - tags = the immutable exact-version tag + the moving tag(s).
// The input may be `v2.0.0-alpha.2` or `2.0.0-alpha.2`; the leading `v` is
// dropped (Docker tags do not carry it).
export const tagsFor = (version, variant, existingTags) => {
  const suffix = variant === 'slim' ? '-slim' : ''
  const bare = stripV(version)
  return [`${bare}${suffix}`, ...movingTags(version, existingTags).map((t) => `${t}${suffix}`)]
}

// Fully-qualified image references (`<image>:<tag>`) for one variant — exactly
// what docker/build-push-action wants in its `tags:` input.
export const imageRefsFor = (image, version, variant, existingTags) => tagsFor(version, variant, existingTags).map((t) => `${image}:${t}`)

// Tags for a build of a main commit that is not a release (docker-unstable.yml):
// the moving `unstable` tag plus an immutable `unstable-<short sha>` so a
// deployment tracking `unstable` can roll back to the previous commit's image.
// They never carry a version, so they cannot collide with any release tag.
export const unstableTagsFor = (sha, variant) => {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error(`release-tags: invalid commit sha '${sha}'`)
  const suffix = variant === 'slim' ? '-slim' : ''
  return [`unstable${suffix}`, `unstable-${sha.slice(0, 7)}${suffix}`]
}

export const unstableImageRefsFor = (image, sha, variant) => unstableTagsFor(sha, variant).map((t) => `${image}:${t}`)

// --- CLI -------------------------------------------------------------------
// `node scripts/release-tags.mjs --image crowi/crowi --dist-version v2.0.0-alpha.2 --variant full`
// prints the newline-joined fully-qualified image refs (the format
// docker/build-push-action's `tags:` accepts) so docker.yml feeds the SAME tag
// rule into the build instead of re-encoding it in metadata-action's tag DSL.
// `--existing-tags-from-git` (or `--existing-tags v2.0.2,v2.0.1`, for tests)
// restricts the moving tags to the version that is newest of its kind.
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2)
  const opt = (name, fallback) => {
    const i = argv.indexOf(name)
    return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
  }
  const image = opt('--image', 'crowi/crowi')
  const distVersion = opt('--dist-version', null)
  const unstableSha = opt('--unstable-sha', null)
  const variant = opt('--variant', 'full')
  if (!distVersion === !unstableSha) {
    console.error('release-tags: exactly one of --dist-version <v...> or --unstable-sha <sha> is required in CLI mode')
    process.exit(1)
  }
  if (variant !== 'full' && variant !== 'slim') {
    console.error(`release-tags: unknown --variant '${variant}' (expected full | slim)`)
    process.exit(1)
  }
  const existingFromGit = argv.includes('--existing-tags-from-git')
  // Imported here, not at the top: the file keeps no static imports (see above).
  const { execFileSync } = existingFromGit ? await import('node:child_process') : {}
  const existingList = opt('--existing-tags', null)
  const existingTags = existingFromGit
    ? execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).split('\n').filter(Boolean)
    : existingList === null
      ? undefined
      : existingList.split(',').filter(Boolean)
  const refs = distVersion
    ? imageRefsFor(image, distVersion, variant, existingTags)
    : unstableImageRefsFor(image, unstableSha, variant)
  process.stdout.write(`${refs.join('\n')}\n`)
}
