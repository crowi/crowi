import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { CALL_MS, DEADLINE_MS, buildRecord, expectedTags, findArtifact, isFailure, judge, normalizePackument, run, verify } from './npm-dist-tags.mjs';

const MIN = 60 * 1000;

const fakeClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms), advance: (ms) => void (t += ms) };
};

/**
 * A registry model. packages: { name: { versions: { v: { deprecated } }, tags, failReads } }.
 * Every read takes `callMs` of the injected clock, capped by the timeout the caller gives it (a call
 * slower than its timeout times out); `failReads` answers reads with an error.
 */
const fakeNpm = (clock, packages, { callMs = 1000 } = {}) => {
  const timeouts = [];
  const spend = (timeoutMs) => {
    timeouts.push(timeoutMs);
    clock.advance(Math.min(callMs, timeoutMs));
    return callMs > timeoutMs;
  };
  const registry = async (name, timeoutMs) => {
    if (spend(timeoutMs)) return { state: 'error', error: 'timed out' };
    const pkg = packages[name];
    if (!pkg) return { state: 'missing' };
    if (pkg.failReads) return { state: 'error', error: 'HTTP 503' };
    return normalizePackument({ 'dist-tags': { ...pkg.tags }, versions: pkg.versions });
  };
  return { registry, timeouts };
};

const PRE = { mode: 'pre', tag: 'rc' };
const record = (packages, { kind = 'main', rcLine = '', preState = PRE, problems = [] } = {}) => ({ schema: 1, kind, rcLine, preState, packages, problems });
const pkg = (name, version, tag = 'rc', noStableOnNpm = false) => ({ name, version, tag, noStableOnNpm });
const LINE = { kind: 'line', rcLine: 'dev-2.1' };
const STABLE = { preState: null, rcLine: 'dev-2.1' };

describe('record: the plan against the action output', () => {
  const manifest = {
    path: 'P',
    kind: 'main',
    rcLine: '',
    preState: PRE,
    empty: false,
    packages: [
      { name: '@crowi/api', version: '2.0.0-rc.39', tag: 'rc', noStableOnNpm: true, expectedTag: 'rc' },
      { name: '@crowi/admin-cli', version: '0.1.0-alpha.10', tag: 'latest', noStableOnNpm: true, expectedTag: 'latest' },
    ],
  };

  test('reads the published-packages list and keeps only what is both planned and published', () => {
    const r = buildRecord({ manifest, publishedText: JSON.stringify([{ name: '@crowi/api', version: '2.0.0-rc.39' }, { name: '@crowi/admin-cli', version: '0.1.0-alpha.10' }]) });
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.packages.map((p) => `${p.name}@${p.version}:${p.tag}`), ['@crowi/api@2.0.0-rc.39:rc', '@crowi/admin-cli@0.1.0-alpha.10:latest']);
    assert.equal(r.kind, 'main');
    assert.deepEqual(r.preState, PRE);
  });

  test('an empty list after a successful publish is a problem', () => {
    const r = buildRecord({ manifest, publishedText: '[]' });
    assert.equal(r.packages.length, 0);
    assert.match(r.problems.join('\n'), /listed no published packages/);
  });

  test('the old output name (empty string) is a problem, not a silent no-op', () => {
    const r = buildRecord({ manifest, publishedText: '' });
    assert.equal(r.packages.length, 0);
    assert.match(r.problems.join('\n'), /not a list/);
  });

  test('a plan-only package and an actual-only package are both reported and neither is acted on', () => {
    const r = buildRecord({ manifest, publishedText: JSON.stringify([{ name: '@crowi/api', version: '2.0.0-rc.39' }, { name: '@crowi/other', version: '1.0.0' }]) });
    assert.deepEqual(r.packages.map((p) => p.name), ['@crowi/api']);
    assert.match(r.problems.join('\n'), /@crowi\/other@1\.0\.0 was published but is not in the pre-publish plan/);
    assert.match(r.problems.join('\n'), /@crowi\/admin-cli@0\.1\.0-alpha\.10 was planned but the action did not report it/);
  });

  test('the CLI writes the record and exits 0 even with problems, so the Release run stays green', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'npm-dist-tags-'));
    try {
      writeFileSync(path.join(dir, 'm.json'), JSON.stringify(manifest));
      const out = path.join(dir, 'record.json');
      const code = await run(['record', '--manifest', path.join(dir, 'm.json'), '--published-json', '[]', '--out', out]);
      assert.equal(code, 0);
      assert.match(JSON.parse(readFileSync(out, 'utf8')).problems.join('\n'), /listed no published packages/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('record: never fails the Release run', () => {
  test('an unreadable manifest still writes a record that carries the problem, with exit 0', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'npm-dist-tags-'));
    try {
      const out = path.join(dir, 'record.json');
      const code = await run(['record', '--manifest', path.join(dir, 'missing.json'), '--published-json', '[]', '--out', out]);
      assert.equal(code, 0);
      const rec = JSON.parse(readFileSync(out, 'utf8'));
      assert.deepEqual(rec.packages, []);
      assert.match(rec.problems.join('\n'), /could not be built/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI exit codes', () => {
  const capture = async (fn) => {
    const original = process.stdout.write;
    let text = '';
    process.stdout.write = (chunk) => {
      text += chunk;
      return true;
    };
    try {
      return { code: await fn(), text };
    } finally {
      process.stdout.write = original;
    }
  };

  test('verify exits 1 with ::error:: lines and the fix command on a failure', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'npm-dist-tags-'));
    try {
      const file = path.join(dir, 'record.json');
      writeFileSync(file, JSON.stringify(record([pkg('@crowi/api', '2.0.0-rc.39')])));
      const clock = fakeClock();
      const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.39': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } });
      const summary = path.join(dir, 'verify.md');
      const r = await capture(() => run(['verify', '--record', file, '--summary', summary], { registry, clock }));
      assert.equal(r.code, 1);
      assert.match(r.text, /::error::@crowi\/api@2\.0\.0-rc\.39 .*run: npm dist-tag add @crowi\/api@2\.0\.0-rc\.39 latest/);
      assert.match(readFileSync(summary, 'utf8'), /\| @crowi\/api@2\.0\.0-rc\.39 \|/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verify exits 0 when every tag is right', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'npm-dist-tags-'));
    try {
      const file = path.join(dir, 'record.json');
      writeFileSync(file, JSON.stringify(record([pkg('@crowi/api', '2.0.0-rc.39')])));
      const clock = fakeClock();
      const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.39': {} }, tags: { latest: '2.0.0-rc.39', rc: '2.0.0-rc.39' } } });
      const r = await capture(() => run(['verify', '--record', file], { registry, clock }));
      assert.equal(r.code, 0);
      assert.doesNotMatch(r.text, /::error::/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verify of an artifact without the record fails and says so', async () => {
    await assert.rejects(run(['verify', '--record', path.join(tmpdir(), 'no-such-dir-xyz', 'release-record.json')]), /Record the published packages" step failed/);
  });
});

describe('expected tags and the verdict on each', () => {
  const tagsOf = (rec, p) => expectedTags(rec, p).map((c) => `${c.tag}=${c.want}`);
  const pack = (tags, versions = {}) => normalizePackument({ 'dist-tags': tags, versions });

  test('main in pre mode: latest and the pre tag are this version; only latest when changesets chose latest', () => {
    assert.deepEqual(tagsOf(record([]), pkg('a', '2.0.0-rc.1', 'rc')), ['latest=version', 'rc=version']);
    assert.deepEqual(tagsOf(record([]), pkg('a', '0.1.0-rc.1', 'latest')), ['latest=version']);
  });

  test('main stable: latest is this version', () => {
    assert.deepEqual(tagsOf(record([], STABLE), pkg('a', '2.0.1', 'latest')), ['latest=version']);
    assert.deepEqual(tagsOf(record([], { preState: null }), pkg('a', '2.0.0', 'latest')), ['latest=version']);
  });

  test('RC line with a stable history: rc is this version and latest is a stable version', () => {
    assert.deepEqual(tagsOf(record([], LINE), pkg('a', '2.1.0-rc.0', 'rc', false)), ['rc=version', 'latest=stable']);
  });

  test('RC line first publish (no stable on npm): rc is this version, latest may point anywhere', () => {
    assert.deepEqual(tagsOf(record([], LINE), pkg('a', '0.1.0-rc.0', 'rc', true)), ['rc=version']);
  });

  test('RC line where changesets chose latest (rc-only history): latest is this version', () => {
    assert.deepEqual(tagsOf(record([], LINE), pkg('a', '0.1.0-rc.3', 'latest', true)), ['latest=version']);
  });

  test('superseded only by a newer version allowed on that tag', () => {
    const latest = { tag: 'latest', want: 'version' };
    const rc = { tag: 'rc', want: 'version' };
    const p = pkg('a', '2.0.0-rc.39');
    assert.equal(judge('main-pre', p, latest, pack({ latest: '2.0.0-rc.39' })), 'ok');
    assert.equal(judge('main-pre', p, latest, pack({ latest: '2.0.0-rc.40' })), 'superseded');
    assert.equal(judge('main-pre', p, latest, pack({ latest: '2.0.0-rc.38' })), 'wrong');
    assert.equal(judge('main-pre', p, latest, pack({})), 'wrong');
    assert.equal(judge('main-stable', pkg('a', '2.0.0', 'latest'), latest, pack({ latest: '2.1.0-rc.0' })), 'wrong', 'an RC never supersedes a stable on latest');
    assert.equal(judge('main-stable', pkg('a', '2.0.0', 'latest'), latest, pack({ latest: '2.0.1' })), 'superseded');
    assert.equal(judge('line', pkg('a', '2.1.0-rc.0'), rc, pack({ rc: '2.1.0-rc.1' })), 'superseded');
    assert.equal(judge('line', pkg('a', '2.1.0-rc.0'), rc, pack({ rc: '2.1.0' })), 'wrong', 'a stable does not belong on rc');
    assert.equal(judge('line', p, { tag: 'latest', want: 'stable' }, pack({ latest: '2.0.0' })), 'ok');
    assert.equal(judge('line', p, { tag: 'latest', want: 'stable' }, pack({ latest: '2.1.0-rc.0' })), 'wrong');
  });

  test('a deprecated version skips only the checks that expect this version', () => {
    const p = pkg('a', '2.1.0-rc.0');
    const deprecated = pack({ latest: '2.1.0-rc.0', rc: '2.0.0-rc.1' }, { '2.1.0-rc.0': { deprecated: 'bad' } });
    assert.equal(judge('line', p, { tag: 'rc', want: 'version' }, deprecated), 'deprecated');
    assert.equal(judge('line', p, { tag: 'latest', want: 'stable' }, deprecated), 'wrong');
  });
});

describe('verify: the registry against the expected tags', () => {
  test('tags that arrive within the polling window pass', async () => {
    const clock = fakeClock();
    const reg = { '@crowi/api': { versions: { '2.0.0-rc.39': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } };
    const { registry } = fakeNpm(clock, reg);
    const sleep = async (ms) => {
      await clock.sleep(ms);
      if (clock.now() >= 5 * MIN) reg['@crowi/api'].tags.latest = '2.0.0-rc.39';
    };
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock: { now: clock.now, sleep } });
    assert.deepEqual(rows.map((r) => r.result), ['ok']);
  });

  test('main in pre mode with latest left behind fails with the command to fix it', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.38': {}, '2.0.0-rc.39': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.deepEqual(rows.map((r) => r.result), ['wrong-tag']);
    assert.equal(rows[0].command, 'npm dist-tag add @crowi/api@2.0.0-rc.39 latest');
    assert.ok(clock.now() <= DEADLINE_MS);
  });

  test('RC line first publish with no latest dist-tag at all passes', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/new': { versions: { '0.1.0-rc.0': {} }, tags: { rc: '0.1.0-rc.0' } } });
    const rows = await verify({ record: record([pkg('@crowi/new', '0.1.0-rc.0', 'rc', true)], LINE), registry, clock });
    assert.deepEqual(rows.map((r) => r.result), ['ok']);
  });

  test('a version that is not on npm gets no command', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.38': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.38' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.ok(rows.every((r) => r.result === 'wrong-tag' && r.command === ''));
    assert.match(rows[0].detail, /not on npm/);
  });

  test('when the last read failed, the wrong tag is reported without a command', async () => {
    const clock = fakeClock();
    const reg = { '@crowi/api': { versions: { '2.0.0-rc.39': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } };
    const { registry } = fakeNpm(clock, reg);
    const sleep = async (ms) => {
      await clock.sleep(ms);
      reg['@crowi/api'].failReads = true;
    };
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock: { now: clock.now, sleep } });
    assert.deepEqual(rows.map((r) => [r.result, r.command]), [['wrong-tag', '']]);
    assert.match(rows[0].detail, /last read failed \(HTTP 503\)/);
  });

  test('a registry that never answers is a read error without a command, inside the deadline', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: {}, tags: {}, failReads: true } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.deepEqual(rows.map((r) => [r.result, r.command ?? '']), [['read-error', '']]);
    assert.ok(clock.now() <= DEADLINE_MS);
  });

  test('slow registry calls never run past the deadline: each call is capped to the time left', async () => {
    const clock = fakeClock();
    const packages = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`@crowi/p${i}`, { versions: {}, tags: {} }]));
    const { registry, timeouts } = fakeNpm(clock, packages, { callMs: 90 * 1000 });
    const rows = await verify({ record: record(Object.keys(packages).map((n) => pkg(n, '1.0.0-rc.1'))), registry, clock });
    assert.equal(rows.length, 8);
    assert.ok(rows.every((r) => r.result === 'read-error'));
    assert.ok(clock.now() <= DEADLINE_MS, `ran until ${clock.now() / MIN} min`);
    assert.ok(timeouts.every((t) => t > 0 && t <= CALL_MS));
  });

  test('a deprecated version is reported without a fix command', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.39': { deprecated: 'bad' } }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.deepEqual(rows.map((r) => [r.result, r.command ?? '']), [['skipped-deprecated', '']]);
  });

  test('RC line: a deprecated RC still has its latest checked for a stable', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0': {}, '2.1.0-rc.0': { deprecated: 'bad' } }, tags: { latest: '2.1.0-rc.0', rc: '2.1.0-rc.0' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.1.0-rc.0', 'rc', false)], LINE), registry, clock });
    assert.deepEqual(rows.map((r) => [r.result, r.command]), [['wrong-tag', 'npm dist-tag add @crowi/api@2.0.0 latest']]);
  });

  test('an old release re-verified after a newer one is superseded, not wrong', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.39': {}, '2.0.0-rc.40': {} }, tags: { latest: '2.0.0-rc.40', rc: '2.0.0-rc.40' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.deepEqual(rows.map((r) => r.result), ['superseded']);
  });

  test('main stable whose latest points at an RC is wrong, not superseded', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0': {}, '2.1.0-rc.0': {} }, tags: { latest: '2.1.0-rc.0', rc: '2.1.0-rc.0' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0', 'latest')], STABLE), registry, clock });
    assert.deepEqual(rows.map((r) => [r.result, r.command]), [['wrong-tag', 'npm dist-tag add @crowi/api@2.0.0 latest']]);
  });

  test('a wrong tag with a newer version on npm gets no command that moves it backwards', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/api': { versions: { '2.0.0-rc.38': {}, '2.0.0-rc.39': {}, '2.0.0-rc.40': {} }, tags: { latest: '2.0.0-rc.38', rc: '2.0.0-rc.39' } } });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.0.0-rc.39')]), registry, clock });
    assert.equal(rows[0].result, 'wrong-tag');
    assert.equal(rows[0].command, '');
    assert.match(rows[0].detail, /newer version 2\.0\.0-rc\.40/);
  });

  test('RC line: latest on an RC fails and the fix points latest at the newest stable that is not deprecated, never at the RC', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, {
      '@crowi/api': { versions: { '2.0.0': {}, '2.0.1': { deprecated: 'bad' }, '2.1.0-rc.0': {} }, tags: { latest: '2.1.0-rc.0', rc: '2.1.0-rc.0' } },
    });
    const rows = await verify({ record: record([pkg('@crowi/api', '2.1.0-rc.0', 'rc', false)], LINE), registry, clock });
    assert.deepEqual(rows.map((r) => r.result), ['wrong-tag']);
    assert.equal(rows[0].command, 'npm dist-tag add @crowi/api@2.0.0 latest');
  });

  test('RC line where changesets chose latest: a wrong latest gets no command that puts the RC on latest', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/new': { versions: { '0.1.0-rc.2': {}, '0.1.0-rc.3': {} }, tags: { latest: '0.1.0-rc.2', rc: '0.1.0-rc.3' } } });
    const rows = await verify({ record: record([pkg('@crowi/new', '0.1.0-rc.3', 'latest', true)], LINE), registry, clock });
    assert.equal(rows[0].result, 'wrong-tag');
    assert.equal(rows[0].command, '');
    assert.match(rows[0].detail, /decide by hand/);
  });

  test('RC line first publish: latest on the RC is allowed', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, { '@crowi/new': { versions: { '0.1.0-rc.0': {} }, tags: { latest: '0.1.0-rc.0', rc: '0.1.0-rc.0' } } });
    const rows = await verify({ record: record([pkg('@crowi/new', '0.1.0-rc.0', 'rc', true)], LINE), registry, clock });
    assert.deepEqual(rows.map((r) => r.result), ['ok']);
  });

  test('record problems fail verify even when every tag is right', async () => {
    const clock = fakeClock();
    const { registry } = fakeNpm(clock, {});
    const rows = await verify({ record: record([], { problems: ['publish reported success but the action listed no published packages'] }), registry, clock });
    assert.ok(rows.some(isFailure));
  });
});

describe('find-artifact: no artifact against a failed listing', () => {
  const list = (artifacts) => ({ total_count: artifacts.length, artifacts });

  test('no artifact of that name means the run published nothing', () => {
    assert.equal(findArtifact(list([{ name: 'other', expired: false }]), { name: 'dist-version' }), false);
    assert.equal(findArtifact(list([]), { name: 'dist-version' }), false);
  });

  test('a live artifact of that commit is present', () => {
    assert.equal(findArtifact(list([{ name: 'dist-version', expired: false, workflow_run: { head_sha: 'abc' } }]), { name: 'dist-version', headSha: 'abc' }), true);
  });

  test('a malformed listing, an expired artifact or another commit\'s artifact is an error, never "nothing published"', () => {
    assert.throws(() => findArtifact({ message: 'Bad credentials' }, { name: 'dist-version' }), /no artifacts array/);
    assert.throws(() => findArtifact(list([{ name: 'dist-version', expired: true }]), { name: 'dist-version' }), /expired/);
    assert.throws(() => findArtifact(list([{ name: 'dist-version', expired: false, workflow_run: { head_sha: 'def' } }]), { name: 'dist-version', headSha: 'abc' }), /different commit/);
  });
});
