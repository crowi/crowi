// Unit tests for scripts/dev-ports.mjs. Run with `node --test` (built-in
// runner, matches `packages/api-contract/src/util/html-elements.test.ts`) —
// no dev dependency needed, per the zero-dep constraint for root `scripts/`.
//
// Registry/lock tests use a temp dir per test (never the real
// `~/.crowi-dev-ports.json`), and the OS port probe is stubbed out (`isRangeFree`
// is always injected) so the suite never binds a real socket or depends on the
// host's actual port availability.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  acquireLock,
  allocateAnchor,
  buildAllowedDevOrigins,
  isolatedDbName,
  localIpv4Origins,
  MAIN_ANCHOR,
  normalizeWorktreeKey,
  parseTailscaleHostname,
  pickNextAnchor,
  portsForAnchor,
  pruneRegistry,
  readDevLocalConfig,
  readEnvFileValue,
  readRegistry,
  resolveBaseMongoUri,
  shouldStartMainPortal,
  stealStaleLock,
  withMongoDbName,
  writeRegistry,
 resolveDevClientUrl } from './dev-ports.mjs'

let tmpDir

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowi-dev-ports-test-'))
})

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

function tmpPaths(name) {
  return {
    registryPath: path.join(tmpDir, `${name}.registry.json`),
    lockPath: path.join(tmpDir, `${name}.lock`),
  }
}

const alwaysFree = async () => true

describe('normalizeWorktreeKey', () => {
  it('strips the crowi- prefix from a feature worktree dir', () => {
    assert.equal(normalizeWorktreeKey('/Volumes/working/crowi/crowi-feature-foo'), 'feature-foo')
  })

  it('maps the bare "crowi" checkout to "main"', () => {
    assert.equal(normalizeWorktreeKey('/Volumes/working/crowi/crowi'), 'main')
  })

  it('passes through a dir with no crowi- prefix unchanged', () => {
    assert.equal(normalizeWorktreeKey('/tmp/some-other-checkout'), 'some-other-checkout')
  })
})

describe('shouldStartMainPortal', () => {
  it('is true only for the main worktree', () => {
    assert.equal(shouldStartMainPortal('main', {}), true)
    assert.equal(shouldStartMainPortal('feature-foo', {}), false)
  })

  it('can be opted out with CROWI_DEV_NO_PORTAL=1', () => {
    assert.equal(shouldStartMainPortal('main', { CROWI_DEV_NO_PORTAL: '1' }), false)
    // any other value does not opt out
    assert.equal(shouldStartMainPortal('main', { CROWI_DEV_NO_PORTAL: '0' }), true)
  })
})

describe('portsForAnchor', () => {
  it('lays out api/web/site/proxy at anchor..anchor+3', () => {
    assert.deepEqual(portsForAnchor(4310), { api: 4310, web: 4311, site: 4312, proxy: 4313 })
  })
})

describe('registry read/write', () => {
  it('returns {} when the file does not exist', () => {
    const { registryPath } = tmpPaths('missing')
    assert.deepEqual(readRegistry(registryPath), {})
  })

  it('round-trips through writeRegistry/readRegistry, sorted', () => {
    const { registryPath } = tmpPaths('roundtrip')
    writeRegistry({ b: 4320, a: 4310 }, registryPath)
    assert.deepEqual(readRegistry(registryPath), { a: 4310, b: 4320 })
    // sorted keys in the persisted file (stable diffs when eyeballed)
    assert.equal(fs.readFileSync(registryPath, 'utf8'), '{\n  "a": 4310,\n  "b": 4320\n}\n')
  })

  it('recovers from a corrupt registry file instead of throwing', () => {
    const { registryPath } = tmpPaths('corrupt')
    fs.writeFileSync(registryPath, 'not json{{{')
    assert.deepEqual(readRegistry(registryPath), {})
  })
})

describe('pickNextAnchor', () => {
  it('returns the start anchor when nothing is used and the range is free', async () => {
    const anchor = await pickNextAnchor({ used: new Set(), isRangeFree: alwaysFree })
    assert.equal(anchor, 4310)
  })

  it('skips anchors already present in `used`', async () => {
    const anchor = await pickNextAnchor({ used: new Set([4310, 4320]), isRangeFree: alwaysFree })
    assert.equal(anchor, 4330)
  })

  it('skips anchors whose OS ports are not free even if unused in the registry', async () => {
    const isRangeFree = async (anchor) => anchor !== 4310
    const anchor = await pickNextAnchor({ used: new Set(), isRangeFree })
    assert.equal(anchor, 4320)
  })
})

describe('stealStaleLock', () => {
  it('only the first of two racing steals on the same stale lock wins (atomic rename)', () => {
    const { lockPath } = tmpPaths('steal-race')
    fs.writeFileSync(lockPath, '999999') // simulate a crashed holder's leftover lockfile

    const first = stealStaleLock(lockPath)
    const second = stealStaleLock(lockPath)

    assert.equal(first, true, 'the first caller must win the steal')
    assert.equal(second, false, 'a second steal on an already-stolen lock must not silently succeed')
    assert.ok(!fs.existsSync(lockPath))
  })

  it('does not throw when the lockfile is already gone', () => {
    const { lockPath } = tmpPaths('steal-missing')
    assert.equal(stealStaleLock(lockPath), false)
  })

  it('does not leave a `.steal.<pid>` temp file behind after winning', () => {
    const { lockPath } = tmpPaths('steal-cleanup')
    fs.writeFileSync(lockPath, '999999')
    assert.equal(stealStaleLock(lockPath), true)
    assert.deepEqual(fs.readdirSync(path.dirname(lockPath)).filter((f) => f.includes('.steal.')), [])
  })
})

describe('acquireLock', () => {
  it('serializes two acquisitions on the same lockfile', async () => {
    const { lockPath } = tmpPaths('lock-serial')
    const release1 = await acquireLock(lockPath, { retries: 5, retryDelayMs: 10 })
    assert.ok(fs.existsSync(lockPath))

    let secondAcquired = false
    const secondPromise = acquireLock(lockPath, { retries: 20, retryDelayMs: 10 }).then((release2) => {
      secondAcquired = true
      release2()
    })

    // Give the retry loop a couple of ticks — it must still be waiting.
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(secondAcquired, false, 'second acquisition must not succeed while the first holds the lock')

    release1()
    await secondPromise
    assert.equal(secondAcquired, true)
  })

  it('steals a stale lock older than staleMs', async () => {
    const { lockPath } = tmpPaths('lock-stale')
    fs.writeFileSync(lockPath, '999999') // simulate a crashed holder's leftover lockfile
    const oldTime = new Date(Date.now() - 60_000)
    fs.utimesSync(lockPath, oldTime, oldTime)

    const release = await acquireLock(lockPath, { retries: 5, retryDelayMs: 10, staleMs: 5000 })
    assert.ok(fs.existsSync(lockPath))
    release()
    assert.ok(!fs.existsSync(lockPath))
  })
})

describe('allocateAnchor', () => {
  it('main always resolves to 4301 regardless of registry contents', async () => {
    const { registryPath, lockPath } = tmpPaths('main')
    const { anchor, source } = await allocateAnchor({ key: 'main', registryPath, lockPath, isRangeFree: alwaysFree })
    assert.equal(anchor, MAIN_ANCHOR)
    assert.equal(source, 'main')
  })

  it('auto-picks the next free anchor for a new key and persists it', async () => {
    const { registryPath, lockPath } = tmpPaths('auto')
    const first = await allocateAnchor({ key: 'feature-a', registryPath, lockPath, isRangeFree: alwaysFree })
    assert.equal(first.anchor, 4310)
    assert.equal(first.source, 'auto')

    const second = await allocateAnchor({ key: 'feature-b', registryPath, lockPath, isRangeFree: alwaysFree })
    assert.equal(second.anchor, 4320)
    assert.deepEqual(readRegistry(registryPath), { 'feature-a': 4310, 'feature-b': 4320 })
  })

  it('reuses the existing anchor for the same key on a re-run', async () => {
    const { registryPath, lockPath } = tmpPaths('reuse')
    const first = await allocateAnchor({ key: 'feature-c', registryPath, lockPath, isRangeFree: alwaysFree })
    const second = await allocateAnchor({ key: 'feature-c', registryPath, lockPath, isRangeFree: alwaysFree })
    assert.equal(second.anchor, first.anchor)
    assert.equal(second.source, 'existing')
  })

  it('an explicit anchor pins and persists regardless of an existing entry', async () => {
    const { registryPath, lockPath } = tmpPaths('explicit')
    await allocateAnchor({ key: 'feature-d', registryPath, lockPath, isRangeFree: alwaysFree })
    const pinned = await allocateAnchor({ key: 'feature-d', explicitAnchor: 4350, registryPath, lockPath, isRangeFree: alwaysFree })
    assert.equal(pinned.anchor, 4350)
    assert.equal(pinned.source, 'explicit')
    assert.deepEqual(readRegistry(registryPath), { 'feature-d': 4350 })
  })

  it('rejects a non-positive-integer explicit anchor', async () => {
    const { registryPath, lockPath } = tmpPaths('invalid')
    await assert.rejects(
      allocateAnchor({ key: 'feature-e', explicitAnchor: -1, registryPath, lockPath, isRangeFree: alwaysFree }),
      /positive integer/,
    )
  })

  it('does not double-allocate under concurrent calls for different keys (race)', async () => {
    const { registryPath, lockPath } = tmpPaths('race')
    const keys = ['w1', 'w2', 'w3', 'w4', 'w5']
    const results = await Promise.all(keys.map((key) => allocateAnchor({ key, registryPath, lockPath, isRangeFree: alwaysFree })))
    const anchors = results.map((r) => r.anchor)
    assert.equal(new Set(anchors).size, anchors.length, 'every concurrently-allocated key must get a distinct anchor')
    assert.deepEqual(
      readRegistry(registryPath),
      Object.fromEntries(keys.map((key, i) => [key, anchors[i]])),
    )
  })

  it('concurrent calls for the SAME key converge on one anchor, not two', async () => {
    const { registryPath, lockPath } = tmpPaths('race-same-key')
    const [a, b] = await Promise.all([
      allocateAnchor({ key: 'shared-key', registryPath, lockPath, isRangeFree: alwaysFree }),
      allocateAnchor({ key: 'shared-key', registryPath, lockPath, isRangeFree: alwaysFree }),
    ])
    assert.equal(a.anchor, b.anchor)
    assert.deepEqual(readRegistry(registryPath), { 'shared-key': a.anchor })
  })
})

describe('pruneRegistry', () => {
  it('drops keys with no matching live worktree', () => {
    const registry = { main: 4301, 'feature-a': 4310, 'feature-gone': 4320 }
    assert.deepEqual(pruneRegistry(registry, ['main', 'feature-a']), { main: 4301, 'feature-a': 4310 })
  })

  it('keeps everything when all keys are live', () => {
    const registry = { main: 4301, 'feature-a': 4310 }
    assert.deepEqual(pruneRegistry(registry, ['main', 'feature-a']), registry)
  })

  it('returns {} when nothing is live', () => {
    assert.deepEqual(pruneRegistry({ main: 4301 }, []), {})
  })
})

describe('readDevLocalConfig', () => {
  it('defaults to not-isolated when dev.local.json is missing', () => {
    assert.deepEqual(readDevLocalConfig(tmpDir), { isolateDb: false })
  })

  it('reads isolateDb: true', () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'wt-'))
    fs.writeFileSync(path.join(dir, 'dev.local.json'), JSON.stringify({ isolateDb: true }))
    assert.deepEqual(readDevLocalConfig(dir), { isolateDb: true })
  })

  it('is tolerant of malformed JSON (fails safe to shared DB)', () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'wt-'))
    fs.writeFileSync(path.join(dir, 'dev.local.json'), '{not valid')
    assert.deepEqual(readDevLocalConfig(dir), { isolateDb: false })
  })
})

describe('withMongoDbName / isolatedDbName', () => {
  it('rewrites a simple host/db URI', () => {
    assert.equal(withMongoDbName('mongodb://localhost/crowi', 'crowi_feature-x'), 'mongodb://localhost/crowi_feature-x')
  })

  it('preserves host:port and query string', () => {
    assert.equal(
      withMongoDbName('mongodb://127.0.0.1:27017/crowi_dev2?retryWrites=true', 'crowi_feature-x'),
      'mongodb://127.0.0.1:27017/crowi_feature-x?retryWrites=true',
    )
  })

  it('handles a URI with no db path segment', () => {
    assert.equal(withMongoDbName('mongodb://localhost:27017', 'crowi_feature-x'), 'mongodb://localhost:27017/crowi_feature-x')
  })

  it('isolatedDbName prefixes the key', () => {
    assert.equal(isolatedDbName('feature-x'), 'crowi_feature-x')
  })

  it('isolatedDbName replaces characters MongoDB refuses in a database name', () => {
    assert.equal(isolatedDbName('dev-2.1'), 'crowi_dev-2_1')
    assert.equal(isolatedDbName('a/b\\c d"e$f'), 'crowi_a_b_c_d_e_f')
  })
})

describe('readEnvFileValue', () => {
  it('reads a plain KEY=value line', () => {
    const file = path.join(tmpDir, 'plain.env')
    fs.writeFileSync(file, 'MONGO_URI=mongodb://localhost/crowi\nOTHER=1\n')
    assert.equal(readEnvFileValue(file, 'MONGO_URI'), 'mongodb://localhost/crowi')
  })

  it('strips matching quotes and ignores comments/blank lines', () => {
    const file = path.join(tmpDir, 'quoted.env')
    fs.writeFileSync(file, '# comment\n\nMONGO_URI="mongodb://localhost/crowi"\n')
    assert.equal(readEnvFileValue(file, 'MONGO_URI'), 'mongodb://localhost/crowi')
  })

  it('returns undefined for a missing file or missing key', () => {
    assert.equal(readEnvFileValue(path.join(tmpDir, 'does-not-exist.env'), 'MONGO_URI'), undefined)
    const file = path.join(tmpDir, 'noval.env')
    fs.writeFileSync(file, 'OTHER=1\n')
    assert.equal(readEnvFileValue(file, 'MONGO_URI'), undefined)
  })
})

describe('resolveBaseMongoUri', () => {
  const originalMongoUri = process.env.MONGO_URI

  after(() => {
    if (originalMongoUri === undefined) delete process.env.MONGO_URI
    else process.env.MONGO_URI = originalMongoUri
  })

  it('prefers an explicit MONGO_URI env var over the .env file', () => {
    const file = path.join(tmpDir, 'base-explicit.env')
    fs.writeFileSync(file, 'MONGO_URI=mongodb://from-file/crowi\n')
    process.env.MONGO_URI = 'mongodb://from-env/crowi'
    assert.equal(resolveBaseMongoUri(file), 'mongodb://from-env/crowi')
  })

  it('falls back to the .env file when MONGO_URI is unset', () => {
    delete process.env.MONGO_URI
    const file = path.join(tmpDir, 'base-fallback.env')
    fs.writeFileSync(file, 'MONGO_URI=mongodb://from-file/crowi\n')
    assert.equal(resolveBaseMongoUri(file), 'mongodb://from-file/crowi')
  })

  it('falls back to the local default when nothing is configured', () => {
    delete process.env.MONGO_URI
    assert.equal(resolveBaseMongoUri(path.join(tmpDir, 'does-not-exist.env')), 'mongodb://localhost:27017/crowi')
  })
})

describe('localIpv4Origins', () => {
  it('returns non-internal IPv4 addresses, skipping loopback and IPv6', () => {
    const interfaces = {
      lo0: [
        { address: '127.0.0.1', family: 'IPv4', internal: true },
        { address: '::1', family: 'IPv6', internal: true },
      ],
      en0: [
        { address: '10.0.3.109', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
      ],
      utun4: [{ address: '100.83.129.55', family: 'IPv4', internal: false }],
    }
    assert.deepEqual(localIpv4Origins(interfaces), ['10.0.3.109', '100.83.129.55'])
  })

  it('accepts the numeric family form (Node 18+)', () => {
    assert.deepEqual(localIpv4Origins({ en0: [{ address: '10.0.0.5', family: 4, internal: false }] }), ['10.0.0.5'])
  })

  it('tolerates an empty / undefined interfaces map', () => {
    assert.deepEqual(localIpv4Origins({}), [])
  })
})

describe('buildAllowedDevOrigins', () => {
  // Inject an empty interfaces map so these stay deterministic (the real
  // os.networkInterfaces() would add this host's own IPs).
  const NO_IFACES = { interfaces: {} }

  it('always includes localhost/127.0.0.1 even with no tailscale host', () => {
    assert.equal(buildAllowedDevOrigins({ tailscaleHost: null, ...NO_IFACES }), 'localhost,127.0.0.1')
  })

  it('appends the tailscale hostname when present', () => {
    assert.equal(
      buildAllowedDevOrigins({ tailscaleHost: 'my-mac.tailnet.ts.net', ...NO_IFACES }),
      'localhost,127.0.0.1,my-mac.tailnet.ts.net',
    )
  })

  it('de-duplicates', () => {
    assert.equal(buildAllowedDevOrigins({ tailscaleHost: 'localhost', ...NO_IFACES }), 'localhost,127.0.0.1')
  })

  // Regression (feature-dev-portal-worktree follow-up): the launcher used to
  // OVERWRITE ALLOWED_DEV_ORIGINS with a bare localhost list when the tailscale
  // CLI was absent. Because turbo now passes the var through and Next won't let
  // .env.local override an already-set process.env var, a host the developer
  // had whitelisted (e.g. 100.83.129.55) got blocked. It must MERGE, not replace.
  it('merges an existing value (string) instead of replacing it', () => {
    const out = buildAllowedDevOrigins({
      tailscaleHost: null,
      existing: '100.83.129.55,nocturne.tailf38f2a.ts.net,dev-nocturne.crowi.wiki',
      interfaces: {},
    }).split(',')
    for (const h of ['localhost', '127.0.0.1', '100.83.129.55', 'nocturne.tailf38f2a.ts.net', 'dev-nocturne.crowi.wiki']) {
      assert.ok(out.includes(h), `expected ${h} in ${JSON.stringify(out)}`)
    }
  })

  it('accepts existing as an array too, trimming and de-duping', () => {
    const out = buildAllowedDevOrigins({ tailscaleHost: null, existing: [' 10.0.3.109 ', 'localhost'], interfaces: {} }).split(',')
    assert.equal(out.filter((h) => h === 'localhost').length, 1)
    assert.ok(out.includes('10.0.3.109'))
  })

  // Model B: the machine's own non-loopback IPv4s are whitelisted so
  // http://<ip>:<port> dev access passes Next's dev-origin/HMR gate WITHOUT the
  // tailscale CLI (the 100.x tailscale address is just another interface IP).
  it('includes non-loopback interface IPv4 addresses (Model B)', () => {
    const out = buildAllowedDevOrigins({
      tailscaleHost: null,
      interfaces: { utun4: [{ address: '100.83.129.55', family: 'IPv4', internal: false }] },
    }).split(',')
    assert.ok(out.includes('100.83.129.55'), `expected the tailscale IP in ${JSON.stringify(out)}`)
  })
})

describe('parseTailscaleHostname', () => {
  it('extracts Self.DNSName and strips the trailing dot', () => {
    const json = JSON.stringify({ Self: { DNSName: 'my-mac.tailnet.ts.net.' } })
    assert.equal(parseTailscaleHostname(json), 'my-mac.tailnet.ts.net')
  })

  it('returns null for malformed JSON', () => {
    assert.equal(parseTailscaleHostname('not json'), null)
  })

  it('returns null when Self.DNSName is missing', () => {
    assert.equal(parseTailscaleHostname(JSON.stringify({ Self: {} })), null)
  })
})

describe('readEnvFileValue --env-file parity (overlay values beat the child own .env read, so parity is load-bearing)', () => {
  const tmpEnv = (content) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowi-envfile-'))
    const file = path.join(dir, '.env')
    fs.writeFileSync(file, content)
    return file
  }

  it('accepts an `export KEY=...` prefix', () => {
    assert.equal(readEnvFileValue(tmpEnv('export CLIENT_URL="https://dev.example"\n'), 'CLIENT_URL'), 'https://dev.example')
  })

  it('last duplicate assignment wins (matching node --env-file)', () => {
    assert.equal(readEnvFileValue(tmpEnv('CLIENT_URL=http://a\nCLIENT_URL=http://b\n'), 'CLIENT_URL'), 'http://b')
  })

  it('strips an unquoted trailing comment but keeps # inside quotes', () => {
    assert.equal(readEnvFileValue(tmpEnv('CLIENT_URL=http://localhost:9999 # temporary override\n'), 'CLIENT_URL'), 'http://localhost:9999')
    assert.equal(readEnvFileValue(tmpEnv('CLIENT_URL="http://h/#frag"\n'), 'CLIENT_URL'), 'http://h/#frag')
  })

  it('strips an unquoted # comment with NO preceding whitespace, matching node --env-file (which does not require a space before #)', () => {
    assert.equal(readEnvFileValue(tmpEnv('CLIENT_URL=http://localhost:9999#temporary\n'), 'CLIENT_URL'), 'http://localhost:9999')
  })
})

describe('resolveDevClientUrl', () => {
  it('derives the worktree proxy origin when no explicit value exists (the OAuth issuer must match the canonical dev entry point)', () => {
    assert.equal(resolveDevClientUrl({ processEnvValue: undefined, envFileValue: null, proxyPort: 4304 }), 'http://localhost:4304')
  })

  it('respects an explicit process-env CLIENT_URL over everything', () => {
    assert.equal(resolveDevClientUrl({ processEnvValue: 'https://wiki.example.com', envFileValue: 'http://localhost:9999', proxyPort: 4304 }), 'https://wiki.example.com')
  })

  it('respects a repo-root .env CLIENT_URL over the derived proxy origin', () => {
    assert.equal(resolveDevClientUrl({ processEnvValue: undefined, envFileValue: 'http://localhost:9999', proxyPort: 4304 }), 'http://localhost:9999')
  })
})
