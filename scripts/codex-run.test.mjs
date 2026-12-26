import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRAPPER = join(REPO_ROOT, '.claude/scripts/codex-run.sh');

/**
 * Run the wrapper with `codex` stubbed by `stubBody`, against a run directory
 * that already holds `existingOut` (the artifact a PREVIOUS invocation left
 * behind — callers key `--out` on a stable path, so this is the normal state,
 * not an exotic one). The Nexus route stays off unless `nexusAllow` gives the
 * allow list, so the machine's own list never changes a result.
 */
function runWithStub({ stubBody, existingOut, nexusAllow, limitedAt, guard, dirName = 'codex-run-test-', args = [] }) {
  const dir = mkdtempSync(join(tmpdir(), dirName));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stub = join(bin, 'codex');
  writeFileSync(stub, stubBody);
  chmodSync(stub, 0o755);

  const out = join(dir, 'out.json');
  const promptFile = join(dir, 'prompt.md');
  const schemaFile = join(dir, 'schema.json');
  writeFileSync(promptFile, 'prompt\n');
  writeFileSync(schemaFile, '{"type":"object"}\n');
  if (existingOut !== undefined) writeFileSync(out, existingOut);

  const allowFile = join(dir, 'nexus-allow');
  const nexusHome = join(dir, 'nexus-home');
  mkdirSync(nexusHome);
  writeFileSync(join(nexusHome, 'config.toml'), '');
  if (nexusAllow !== undefined) writeFileSync(allowFile, nexusAllow);
  const limitedFile = join(dir, 'nexus-limited');
  if (limitedAt) {
    writeFileSync(limitedFile, '');
    utimesSync(limitedFile, limitedAt, limitedAt);
  }
  const guardFile = join(dir, 'direct-guard');
  if (guard !== undefined) writeFileSync(guardFile, `#!/bin/sh\n${guard}\n`, { mode: 0o755 });

  // The operator's Codex stop switch would short-circuit the wrapper before it
  // ever reaches the stubbed codex, so these tests must not inherit it.
  const { CODEX_RUN_FORCE_UNAVAILABLE: _stopSwitch, CODEX_HOME: _codexHome, LANGFUSE_CODEX_TAGS: _tags, LANGFUSE_CODEX_METADATA: _metadata, ...inheritedEnv } = process.env;
  const { status, stderr } = spawnSync('bash', [WRAPPER, '--prompt-file', promptFile, '--schema-file', schemaFile, '--out', out, '--label', 'test', ...args], {
    cwd: REPO_ROOT,
    env: { ...inheritedEnv, OFFLOAD_NEXUS_ALLOW_FILE: allowFile, OFFLOAD_NEXUS_HOME: nexusHome, OFFLOAD_NEXUS_LIMITED_FILE: limitedFile, OFFLOAD_DIRECT_GUARD: guardFile, CALLS: join(dir, 'calls'), PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
  return { status, stderr, out: readFileSync(out, 'utf8'), calls, nexusHome, limited: existsSync(limitedFile) };
}

const EXIT_ZERO_WITHOUT_WRITING = '#!/usr/bin/env bash\nexit 0\n';

test('a previous run\'s output is never reported as this run\'s result', () => {
  // The regression: `succeeded` only checks that `$OUT` is non-empty and
  // parses, so before the fix a leftover artifact made an empty codex run look
  // like a fresh success — every review lens driven through this wrapper could
  // silently return the verdict of an earlier invocation.
  const stale = '{"verdict":"STALE_FROM_PREVIOUS_RUN"}\n';
  const { status, out } = runWithStub({ stubBody: EXIT_ZERO_WITHOUT_WRITING, existingOut: stale });

  assert.notEqual(status, 0, 'wrapper must not report success when codex wrote no output');
  assert.equal(status, 3, 'a run that produced no usable output is an invalid-output failure (exit 3)');
  assert.notEqual(out, stale, 'the stale artifact must not survive for the caller to read');
});

test('a run that writes valid output still succeeds', () => {
  // The fix truncates `$OUT` before every attempt; this pins that it truncates
  // before the run rather than after it.
  const stub = ['#!/usr/bin/env bash', 'while [ $# -gt 0 ]; do', '  if [ "$1" = "-o" ]; then printf \'{"verdict":"FRESH"}\' > "$2"; fi', '  shift', 'done', 'exit 0', ''].join('\n');
  const { status, out } = runWithStub({ stubBody: stub, existingOut: '{"verdict":"STALE_FROM_PREVIOUS_RUN"}\n' });

  assert.equal(status, 0);
  assert.equal(JSON.parse(out).verdict, 'FRESH');
});

// Logs `<CODEX_HOME>|<model>|<tags>` per call. With `failNexus`, calls that carry a
// CODEX_HOME print it and fail.
const recordingStub = ({ failNexus = '' } = {}) => `#!/usr/bin/env bash
model=none; out=
while [ $# -gt 0 ]; do
  case "$1" in -m) model="$2"; shift ;; -o) out="$2"; shift ;; esac
  shift
done
echo "\${CODEX_HOME:-direct}|$model|$(case "$LANGFUSE_CODEX_TAGS" in *route:nexus*) echo tagged ;; esac)" >> "$CALLS"
${failNexus && `if [ -n "\${CODEX_HOME:-}" ]; then echo "${failNexus}" >&2; exit 1; fi`}
printf '{"ok":true}' > "$out"
`;

test('a listed checkout goes through Nexus, which picks the model', () => {
  const { status, calls, nexusHome } = runWithStub({ stubBody: recordingStub(), nexusAllow: `# comment\n${REPO_ROOT}\n`, args: ['--tier', 'terra'] });
  assert.equal(status, 0);
  assert.deepEqual(calls, [`${nexusHome}|none|tagged`]);
});

test('an expired key or an outage of Nexus falls back to the direct route with the tier model', () => {
  for (const failNexus of ['401 Unauthorized', 'stream error: connection refused']) {
    const { status, stderr, calls, nexusHome } = runWithStub({ stubBody: recordingStub({ failNexus }), nexusAllow: REPO_ROOT, args: ['--tier', 'terra'] });
    assert.equal(status, 0, failNexus);
    assert.equal(calls[0], `${nexusHome}|none|tagged`);
    assert.match(calls.at(-1), /^direct\|gpt-[^|]+\|$/);
    // Callers read this text while the direct route is still running.
    assert.match(stderr, /still running over the direct route/, failNexus);
    assert.doesNotMatch(stderr, /codex unavailable|no retry/, failNexus);
  }
});

const writes = (json, stderr) =>
  ['#!/usr/bin/env bash', 'echo run >> "$CALLS"', stderr ? `echo '${stderr}' >&2` : ':', 'while [ $# -gt 0 ]; do', `  if [ "$1" = "-o" ]; then printf '%s' '${json}' > "$2"; fi`, '  shift', 'done', ''].join('\n');

test('a review with no findings counts only when codex ran a command', () => {
  const unread = runWithStub({ stubBody: writes('{"findings":[]}') });
  assert.equal(unread.status, 3);
  assert.equal(unread.calls.length, 2, 'it is retried once');
  assert.match(unread.stderr, /without reading anything/);

  assert.equal(runWithStub({ stubBody: writes('{"findings":[]}', ' succeeded in 12ms:') }).status, 0);
  assert.equal(runWithStub({ stubBody: writes('{"findings":[{"id":"F1"}]}') }).status, 0);
  assert.equal(runWithStub({ stubBody: writes('{"verdict":"ok","detail":{"findings":[]}}') }).status, 0);
  assert.equal(runWithStub({ stubBody: writes('{"findings":[]}', 'the diff handles HTTP 401') }).status, 3, 'words of the prompt are not an outage');
});

test('a verdict on a document counts only when codex ran a command, whatever it says', () => {
  for (const answer of ['{"verdict":"OK","blocking":[]}', '{"verdict":"ISSUES","blocking":["could not check the code"]}']) {
    const unread = runWithStub({ stubBody: writes(answer) });
    assert.equal(unread.status, 3, answer);
    assert.match(unread.stderr, /without reading anything/);
    assert.equal(runWithStub({ stubBody: writes(answer, ' succeeded in 12ms:') }).status, 0, answer);
    assert.equal(runWithStub({ stubBody: writes(answer, ' exited 1 in 12ms:') }).status, 0, 'diff reports a difference with exit 1');
    assert.equal(runWithStub({ stubBody: writes(answer, ' exited 127 in 12ms:') }).status, 3, 'a command that did not run reads nothing');
  }
});

test('a command run in the first attempt does not vouch for the second', () => {
  const stub = writes('{"findings":[]}').replace(':\n', 'if [ "$(wc -l < "$CALLS")" -eq 1 ]; then echo " succeeded in 12ms:" >&2; exit 1; fi\n');
  assert.equal(runWithStub({ stubBody: stub }).status, 3);
});

test('invalid output from Nexus is exit 3, without a direct run', () => {
  const { status, calls } = runWithStub({ stubBody: `${recordingStub()}: > "$out"\n`, nexusAllow: REPO_ROOT });
  assert.equal(status, 3);
  assert.ok(calls.every((call) => !call.startsWith('direct')));
});

test('a path that contains an outage word is not an outage', () => {
  // The wrapper logs its own command line and route, paths included, to the file it searches for codex's errors.
  for (const nexusAllow of [undefined, REPO_ROOT]) {
    const run = (stubBody) => runWithStub({ stubBody, dirName: 'billing-quota-429-', nexusAllow }).status;
    assert.equal(run(EXIT_ZERO_WITHOUT_WRITING), 3);
    assert.equal(run('#!/usr/bin/env bash\necho "401 Unauthorized" >&2\nexit 1\n'), 2, 'an outage codex reports still counts');
  }
});

test('a usage limit of Nexus is remembered for an hour, and nothing else is', () => {
  const run = (options) => runWithStub({ stubBody: recordingStub(options), nexusAllow: REPO_ROOT, args: ['--tier', 'terra'], ...options });
  const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);

  const hit = run({ failNexus: 'ERROR: You have hit your usage limit.' });
  assert.equal(hit.status, 0);
  assert.equal(hit.limited, true);
  assert.equal(run({ failNexus: '401 Unauthorized' }).limited, false);
  assert.equal(run({ failNexus: '401 Unauthorized, while reading: + if usage limit is hit' }).limited, false, 'text it read is not its own error');

  const skipped = run({ limitedAt: minutesAgo(30) });
  assert.equal(skipped.calls.length, 1);
  assert.match(skipped.calls[0], /^direct\|gpt-[^|]+\|$/);

  const retried = run({ limitedAt: minutesAgo(90) });
  assert.deepEqual(retried.calls, [`${retried.nexusHome}|none|tagged`]);
});

test('a failing direct guard makes the direct route unavailable, and only that route', () => {
  const guard = 'echo "over the limit set on this machine" >&2; exit 1';
  const stopped = runWithStub({ stubBody: recordingStub(), guard, existingOut: '{"verdict":"STALE"}' });
  assert.equal(stopped.status, 2);
  assert.deepEqual(stopped.calls, []);
  assert.equal(stopped.out, '');
  assert.match(stopped.stderr, /over the limit set on this machine/);

  assert.equal(runWithStub({ stubBody: recordingStub(), guard, nexusAllow: REPO_ROOT }).status, 0);
  assert.equal(runWithStub({ stubBody: recordingStub({ failNexus: '401 Unauthorized' }), guard, nexusAllow: REPO_ROOT }).status, 2);
  assert.equal(runWithStub({ stubBody: recordingStub(), guard: 'echo quota ok; exit 0' }).status, 0);
});

test('an explicit model, an unlisted checkout and a sibling directory with the same prefix stay direct', () => {
  const direct = (options) => runWithStub({ stubBody: recordingStub(), ...options }).calls;
  assert.deepEqual(direct({ nexusAllow: REPO_ROOT, args: ['--model', 'some-model'] }), ['direct|some-model|']);
  assert.match(direct({ args: ['--tier', 'terra'] })[0], /^direct\|gpt-[^|]+\|$/);
  assert.match(direct({ nexusAllow: REPO_ROOT.replace(/\/$/, '').slice(0, -1), args: ['--tier', 'terra'] })[0], /^direct\|gpt-[^|]+\|$/);
});

test('codex gets the real git ahead of the macOS shim, and no login shell', () => {
  const developer = mkdtempSync(join(tmpdir(), 'codex-run-developer-'));
  mkdirSync(join(developer, 'usr/bin'), { recursive: true });
  writeFileSync(join(developer, 'usr/bin/git'), '#!/bin/sh\n', { mode: 0o755 });
  const tools = mkdtempSync(join(tmpdir(), 'codex-run-tools-'));
  writeFileSync(join(tools, 'xcode-select'), `#!/bin/sh\necho '${developer}'\n`, { mode: 0o755 });

  const stubBody = `#!/usr/bin/env bash\nprintf '%s\\n' "$PATH" "$*" > "$CALLS"\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\necho '{"ok":true}' > "$out"\n`;
  const savedPath = process.env.PATH;
  process.env.PATH = `${tools}:${savedPath}`;
  let result;
  try {
    result = runWithStub({ stubBody });
  } finally {
    process.env.PATH = savedPath;
  }

  assert.equal(result.status, 0, result.stderr);
  const [path, argv] = result.calls;
  const dirs = path.split(':');
  const real = dirs.indexOf(join(developer, 'usr/bin'));
  assert.ok(real > 0, 'the real git is on PATH, but not first');
  assert.equal(dirs[real + 1], '/usr/bin');
  assert.match(argv, /-c allow_login_shell=false/);
});
