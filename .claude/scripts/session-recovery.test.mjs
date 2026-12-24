import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { claim, cli, findOwnerPid, hookText, recoveryDir, release } from './session-recovery.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-recovery.mjs');
const HOST = 'test-host';
const LIVE = new Set([100, 200]);
const isAlive = (pid) => LIVE.has(pid);

let dir;
let wt;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'crowi-recovery-'));
  wt = '/work/crowi-feature-x';
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const opts = (extra = {}) => ({ dir, host: HOST, isAlive, now: () => Date.parse('2026-12-20T00:00:00Z'), ...extra });
const recordOf = (sessionId) => JSON.parse(readFileSync(path.join(dir, 'roles', `${sessionId}.json`), 'utf8'));

describe('claim / release', () => {
  it('records the role and releases it', () => {
    const r = claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-x', phase: '2', cwd: wt, pid: 100 }));
    assert.equal(r.status, 'ok');
    assert.equal(recordOf('s1').phase, '2');
    assert.deepEqual(release(opts({ sessionId: 's1' })), { status: 'ok', released: true });
    assert.equal(existsSync(path.join(dir, 'roles', 's1.json')), false);
    assert.equal(release(opts({ sessionId: 's1' })).released, false);
  });

  it('keeps the phase and next step of the same work, and drops them for other work', () => {
    claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-x', phase: '2', next: 'review', cwd: wt, pid: 100 }));
    claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-x', pid: 100 }));
    assert.equal(recordOf('s1').phase, '2');
    assert.equal(recordOf('s1').next, 'review');
    claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-y', pid: 100 }));
    assert.equal(recordOf('s1').phase, null);
    assert.equal(recordOf('s1').next, null);
  });

  it('refuses a role another live (or uncheckable) session holds, and takes it over once that process is gone', () => {
    claim(opts({ sessionId: 's1', role: 'manager', cwd: '/work/crowi', pid: 100 }));
    const conflict = claim(opts({ sessionId: 's2', role: 'manager', cwd: '/work/crowi', pid: 300 }));
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.holder, 's1');
    claim(opts({ sessionId: 's3', role: 'planner', cwd: '/work/crowi', pid: 100, host: 'other-host' }));
    assert.equal(claim(opts({ sessionId: 's4', role: 'planner', pid: 300 })).status, 'conflict');
    LIVE.delete(100);
    try {
      const r = claim(opts({ sessionId: 's2', role: 'manager', cwd: '/work/crowi', pid: 300 }));
      assert.equal(r.status, 'ok');
      assert.deepEqual(r.tookOver, ['s1']);
    } finally {
      LIVE.add(100);
    }
  });

  it('lets two implementers hold different tasks', () => {
    assert.equal(claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-x', pid: 100 })).status, 'ok');
    assert.equal(claim(opts({ sessionId: 's2', role: 'implementer', taskId: 'feature-y', pid: 200 })).status, 'ok');
  });

  it('rejects bad input', () => {
    assert.equal(claim(opts({ sessionId: 's1', role: 'reviewer' })).status, 'error');
    assert.equal(claim(opts({ sessionId: 's1', role: 'implementer' })).status, 'error');
    assert.equal(claim(opts({ sessionId: 's1', role: 'manager', taskId: 'feature-x' })).status, 'error');
    assert.equal(claim(opts({ sessionId: 's1', role: 'manager', phase: '2' })).status, 'error');
    assert.equal(claim(opts({ sessionId: '../x', role: 'manager' })).status, 'error');
  });
});

describe('hook', () => {
  it('prints nothing for a session without a record', () => {
    assert.equal(hookText(opts({ sessionId: 's9', cwd: wt, pid: 100 })), '');
    claim(opts({ sessionId: 's1', role: 'implementer', taskId: 'feature-x', cwd: wt, pid: 100 }));
    assert.equal(hookText(opts({ sessionId: 's9', cwd: '/work/elsewhere', pid: 300 })), '');
    // the record's own process is alive and is not this one: not ours to take
    assert.equal(hookText(opts({ sessionId: 's9', cwd: wt, pid: 300 })), '');
  });

  it('tells each role how to resume', () => {
    const cases = [
      ['manager', {}, '/crowi-role-manager'],
      ['planner', {}, '/crowi-role-planner'],
      ['dev-2-1', {}, '/agmsg actas dev-2-1'],
      ['dev-2-2', {}, 'release-line.sh checkout dev-2.2'],
      ['dev-2-5', {}, 'release-line.sh checkout dev-2.5'],
      ['implementer', { taskId: 'feature-x', phase: '3' }, '/crowi-feature feature-x --phase=3'],
      ['implementer', { taskId: 'feature-y' }, '/crowi-feature feature-y です'],
    ];
    for (const [i, [role, extra, expected]] of cases.entries()) {
      const sessionId = `r${i}`;
      claim(opts({ sessionId, role, cwd: `/work/r${i}`, pid: 100, ...extra }));
      const text = hookText(opts({ sessionId, cwd: `/work/r${i}`, pid: 100 }));
      assert.ok(text.includes(expected), `${role}: ${text}`);
      release(opts({ sessionId }));
    }
  });

  it('says the background tasks may still run after compact or clear, and have stopped after a restart', () => {
    claim(opts({ sessionId: 's1', role: 'manager', cwd: '/work/crowi', pid: 100, next: 'integrate feature-x' }));
    const compact = hookText(opts({ sessionId: 's1', cwd: '/work/crowi', source: 'compact', pid: 100 }));
    assert.match(compact, /動いたまま残っている/);
    assert.match(compact, /記録された次の手順: integrate feature-x/);
    const restart = hookText(opts({ sessionId: 's1', cwd: '/work/crowi', source: 'startup', pid: 100 }));
    assert.match(restart, /止まっています/);
  });

  it('moves a resumed session onto its new process', () => {
    claim(opts({ sessionId: 's1', role: 'planner', cwd: '/work/crowi', pid: 999 }));
    hookText(opts({ sessionId: 's1', cwd: '/work/crowi', source: 'resume', pid: 200 }));
    assert.equal(recordOf('s1').pid, 200);
  });

  it('continues the record of a session whose process is gone, under the new session id', () => {
    claim(opts({ sessionId: 'old', role: 'implementer', taskId: 'feature-x', phase: '2', cwd: wt, pid: 999 }));
    const text = hookText(opts({ sessionId: 'new', cwd: `${wt}/packages/api`, source: 'resume', pid: 200 }));
    assert.match(text, /前のセッション \(old\) の役割を引き継ぎました/);
    assert.match(text, /--phase=2/);
    assert.equal(recordOf('new').adoptedFrom, 'old');
    assert.equal(existsSync(path.join(dir, 'roles', 'old.json')), false);
  });

  it('continues the record of the same process after /clear changes the session id', () => {
    claim(opts({ sessionId: 'before-clear', role: 'manager', cwd: '/work/crowi', pid: 100 }));
    const text = hookText(opts({ sessionId: 'after-clear', cwd: '/work/crowi', source: 'clear', pid: 100 }));
    assert.match(text, /\/crowi-role-manager/);
    assert.equal(recordOf('after-clear').role, 'manager');
  });

  it('after /clear, continues its own record even when a dead session also worked here', () => {
    claim(opts({ sessionId: 'dead-manager', role: 'manager', cwd: '/work/crowi', pid: 901 }));
    claim(opts({ sessionId: 'planner-before-clear', role: 'planner', cwd: '/work/crowi', pid: 200 }));
    const text = hookText(opts({ sessionId: 'planner-after-clear', cwd: '/work/crowi', source: 'clear', pid: 200 }));
    assert.match(text, /\/crowi-role-planner/);
    assert.equal(recordOf('planner-after-clear').role, 'planner');
    assert.ok(existsSync(path.join(dir, 'roles', 'dead-manager.json')));
  });

  it('lists the candidates instead of guessing when several previous sessions worked here', () => {
    claim(opts({ sessionId: 'a', role: 'manager', cwd: '/work/crowi', pid: 901 }));
    claim(opts({ sessionId: 'b', role: 'planner', cwd: '/work/crowi', pid: 902 }));
    const text = hookText(opts({ sessionId: 'c', cwd: '/work/crowi', pid: 200 }));
    assert.match(text, /複数あります/);
    assert.match(text, /- a: manager/);
    assert.match(text, /- b: planner/);
  });
});

describe('cli', () => {
  it('hook is silent on bad input, and claim/hook/release work through the CLI', () => {
    const env = { CROWI_RECOVERY_DIR: dir, CLAUDE_CODE_SESSION_ID: 'cli-session' };
    assert.deepEqual(cli(['hook'], { env, stdin: () => ({}), ownerPid: () => null }), { text: '' });
    const claimed = cli(['claim', '--role', 'implementer', '--task', 'feature-x', '--phase', '4', '--pid', '4242'], { env, ownerPid: () => null });
    assert.equal(claimed.result.status, 'ok');
    const hook = cli(['hook'], { env, stdin: () => ({ session_id: 'cli-session', cwd: process.cwd(), source: 'compact' }), ownerPid: () => 4242 });
    assert.match(hook.text, /--phase=4/);
    assert.equal(cli(['release'], { env }).result.released, true);
    assert.equal(cli(['bogus'], { env }).result.status, 'error');
  });

  it('runs as a hook command, printing nothing without a record and never failing', () => {
    const env = { ...process.env, CROWI_RECOVERY_DIR: dir };
    const r = spawnSync(process.execPath, [script, 'hook'], { input: JSON.stringify({ session_id: 'nobody', cwd: '/', source: 'startup' }), env, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    const broken = spawnSync(process.execPath, [script, 'hook'], { input: '{not json', env, encoding: 'utf8' });
    assert.equal(broken.status, 0);
  });
});

describe('recoveryDir / findOwnerPid', () => {
  it('uses the git common dir, shared by every worktree', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'crowi-recovery-repo-'));
    // A hook that runs these tests exports GIT_DIR and friends; drop them so
    // the throwaway repository is the one queried.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    try {
      spawnSync('git', ['init', '-q', repo], { env });
      const got = recoveryDir({ cwd: repo, env });
      assert.ok(got.endsWith(`${path.sep}.git${path.sep}crowi-recovery`), got);
      assert.equal(recoveryDir({ cwd: repo, env: { CROWI_RECOVERY_DIR: '/x' } }), '/x');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('walks up to the Claude Code process', () => {
    const tree = { 10: { ppid: 9, comm: 'node' }, 9: { ppid: 8, comm: '/bin/sh' }, 8: { ppid: 1, comm: '2.1.346' } };
    assert.equal(findOwnerPid({ start: 10, ps: (p) => tree[p] ?? null }), 8);
    assert.equal(findOwnerPid({ start: 10, ps: (p) => (p === 10 ? tree[10] : null) }), null);
  });
});
