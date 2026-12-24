#!/usr/bin/env node
// session-recovery — which role a Claude Code session holds in this repository,
// so that a restart, a resume, a compaction or /clear can tell the session how
// to pick its work back up.
//
// Records live under <git-common-dir>/crowi-recovery/roles/<session-id>.json
// (CROWI_RECOVERY_DIR overrides it, for tests). Every worktree of the
// repository shares that directory and git never tracks it.
//
//   claim   --role <role> [--task <id>] [--phase <n>] [--next <text>] [--session <id>] [--pid <n>]
//   hook    SessionStart: reads the hook JSON on stdin and prints how to resume,
//           or nothing when the session has no record
//   release [--session <id>]
//
// Roles: manager, planner, dev-2-x (the owner of a release line; one session each) and implementer
// (one session per task). A record held by another session is taken over only
// once that session's process is gone; a live session, or one whose process
// cannot be checked, keeps its role. The owner process is the Claude Code
// process above this one: the shell that runs this command exits at once.

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROLES = ['manager', 'planner', 'dev-2-1', 'dev-2-2', 'dev-2-4', 'dev-2-5', 'implementer'];
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PHASE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOCK_STALE_MS = 30_000;

const bad = (note) => ({ status: 'error', note });

const defaultAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

function ctx(o = {}) {
  return {
    dir: o.dir,
    now: o.now ?? Date.now,
    host: o.host ?? os.hostname(),
    isAlive: o.isAlive ?? defaultAlive,
  };
}

const iso = (c) => new Date(c.now()).toISOString();
const rolesDir = (c) => path.join(c.dir, 'roles');
const recordFile = (c, sessionId) => path.join(rolesDir(c), `${sessionId}.json`);

function writeAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listRecords(c) {
  const dir = rolesDir(c);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dir, f)))
    .filter((r) => r && SAFE.test(r.sessionId ?? ''));
}

// Claims are serialized by an exclusive-create lock file. One left behind by a
// process that died mid-claim is removed once it is older than LOCK_STALE_MS.
function withLock(c, fn) {
  mkdirSync(rolesDir(c), { recursive: true });
  const lock = path.join(rolesDir(c), '.claim.lock');
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {}
      if (Date.now() > deadline) return bad('another claim is in progress; try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

// 'alive' | 'dead' | 'unknown'. Only 'dead' allows a takeover.
export function ownerState(rec, c) {
  if (!rec.pid || rec.host !== c.host) return 'unknown';
  return c.isAlive(rec.pid) ? 'alive' : 'dead';
}

export function recoveryDir({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.CROWI_RECOVERY_DIR) return env.CROWI_RECOVERY_DIR;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const out = (r.stdout || '').trim();
  return r.status === 0 && out ? path.join(out, 'crowi-recovery') : null;
}

function psLine(pid) {
  const r = spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' });
  const m = /^\s*(\d+)\s+(.*)$/.exec((r.stdout || '').trim());
  return m ? { ppid: Number(m[1]), comm: m[2] } : null;
}

// The Claude Code process above this one (its command name is `claude` or a
// version number such as `2.1.346`). `ps` is injectable for tests.
export function findOwnerPid({ start = process.ppid, ps = psLine } = {}) {
  let pid = start;
  for (let i = 0; i < 10 && pid > 1; i++) {
    const line = ps(pid);
    if (!line) return null;
    if (/claude|^\d+\.\d+\.\d+/i.test(path.basename(line.comm))) return pid;
    pid = line.ppid;
  }
  return null;
}

const holds = (rec, role, taskId) => rec.role === role && (role !== 'implementer' || rec.taskId === taskId);

export function claim(o) {
  const c = ctx(o);
  const { sessionId, role, taskId = null, phase = null, next = null, cwd = null, pid = null } = o;
  if (!SAFE.test(sessionId ?? '')) return bad('--session (or CLAUDE_CODE_SESSION_ID) is required and may use only letters, digits, . _ -');
  if (!ROLES.includes(role)) return bad(`--role must be one of ${ROLES.join(', ')}`);
  if (role === 'implementer' && !SAFE.test(taskId ?? '')) return bad('an implementer needs --task <id>');
  if (role !== 'implementer' && taskId !== null) return bad('--task is only for an implementer');
  if (phase !== null && (role !== 'implementer' || !PHASE.test(phase))) return bad('--phase is only for an implementer, and may use only letters, digits, . _ -');
  return withLock(c, () => {
    const own = readJson(recordFile(c, sessionId));
    const tookOver = [];
    for (const other of listRecords(c)) {
      if (other.sessionId === sessionId || !holds(other, role, taskId)) continue;
      const st = ownerState(other, c);
      if (st !== 'dead') {
        return {
          status: 'conflict',
          note: `session ${other.sessionId} already holds ${role}${taskId ? ` of ${taskId}` : ''} (its process ${st === 'alive' ? 'is alive' : 'cannot be checked'}); a record is taken over only once its process is gone`,
          holder: other.sessionId,
        };
      }
      tookOver.push(other.sessionId);
      rmSync(recordFile(c, other.sessionId), { force: true });
    }
    // Phase and next step belong to one piece of work: a new role or task
    // starts without the old ones unless they are given again.
    const sameWork = own && holds(own, role, taskId);
    const rec = {
      sessionId,
      role,
      taskId,
      phase: phase ?? (sameWork ? own.phase : null) ?? null,
      next: next ?? (sameWork ? own.next : null) ?? null,
      cwd: cwd ?? own?.cwd ?? null,
      pid: pid ?? own?.pid ?? null,
      host: c.host,
      claimedAt: sameWork ? own.claimedAt : iso(c),
      updatedAt: iso(c),
    };
    writeAtomic(recordFile(c, sessionId), rec);
    return { status: 'ok', record: rec, tookOver };
  });
}

export function release({ sessionId, ...o }) {
  const c = ctx(o);
  if (!SAFE.test(sessionId ?? '')) return bad('--session (or CLAUDE_CODE_SESSION_ID) is required');
  const file = recordFile(c, sessionId);
  if (!existsSync(file)) return { status: 'ok', released: false, note: 'no record' };
  rmSync(file, { force: true });
  return { status: 'ok', released: true };
}

// ---- SessionStart hook ----------------------------------------------------

const CLI = 'node .claude/scripts/session-recovery.mjs';

function underCwd(rec, cwd) {
  return Boolean(rec.cwd) && (cwd === rec.cwd || cwd.startsWith(`${rec.cwd}${path.sep}`));
}

function resumeLines(rec, source) {
  const kept = source === 'compact' || source === 'clear';
  const bg = kept
    ? 'このセッションのプロセスは続いているので、background のタスクは動いたまま残っていることがあります。起動し直す前に動いているか確かめてください。'
    : '再起動の後なので、background のタスク (watcher など) は止まっています。';
  const lines = [];
  switch (rec.role) {
    case 'manager':
      lines.push('[session-recovery] このセッションは crowi の manager として記録されています。', `- 最初に /crowi-role-manager を実行して、agmsg・watcher・稼働状態を復元してください。${bg}`);
      break;
    case 'planner':
      lines.push('[session-recovery] このセッションは crowi の planner として記録されています。', `- 最初に /crowi-role-planner を実行して、agmsg・進行中の spec を復元してください。${bg}`);
      break;
    case 'dev-2-1':
    case 'dev-2-2':
    case 'dev-2-4':
    case 'dev-2-5': {
      const line = `dev-${rec.role.slice(4).replace('-', '.')}`;
      lines.push(
        `[session-recovery] このセッションは ${line} の担当 (${rec.role}) として記録されています。`,
        `- agmsg の actas 手順で ${rec.role} として受信を確立し直してください (/agmsg actas ${rec.role})。${bg}`,
        `- \`bash .claude/scripts/status.sh\` と、${line} の checkout (\`bash .claude/scripts/release-line.sh checkout ${line}\`) の \`git status\`・\`git log\` を読み直してから続けてください。`,
      );
      break;
    }
    default:
      lines.push(
        `[session-recovery] このセッションは task ${rec.taskId} の実装 (implementer) として記録されています。`,
        `- agmsg の受信を ${rec.taskId} として確立し直してください (/agmsg actas ${rec.taskId})。${bg}`,
        `- task ファイル (.feature-state/tasks/${rec.taskId}.json) の status と \`git log\` で現状を取り直し、HANDOFF があれば先に読んでください。`,
        rec.phase
          ? `- 続きは /crowi-feature ${rec.taskId} --phase=${rec.phase} です。`
          : `- 続きは /crowi-feature ${rec.taskId} です (途中まで進んでいれば、現状を取り直してから)。`,
      );
  }
  if (rec.next) lines.push(`- 記録された次の手順: ${rec.next}`);
  return lines;
}

export function hookText({ sessionId, cwd, source = 'startup', pid = null, ...o }) {
  const c = ctx(o);
  if (!SAFE.test(sessionId ?? '')) return '';
  let rec = readJson(recordFile(c, sessionId));
  const lines = [];
  if (!rec && cwd) {
    // A resume, /clear and a restart can come back under a new session id.
    // The session that worked in this directory is the one this session
    // continues when its process is gone, or when it is this very process
    // (/clear keeps the process and changes the id).
    const here = listRecords(c).filter((r) => r.sessionId !== sessionId && underCwd(r, cwd));
    const sameProcess = here.filter((r) => pid && r.pid === pid && r.host === c.host);
    // This process's own record wins over any dead session's: after /clear the
    // session is still the one that made it.
    const previous = sameProcess.length ? sameProcess : here.filter((r) => ownerState(r, c) === 'dead');
    if (previous.length > 1) {
      return [
        '[session-recovery] この場所で作業していた前のセッションの記録が複数あります。自分の役割のものを選んで記録し直してください。',
        ...previous.map((r) => `- ${r.sessionId}: ${r.role}${r.taskId ? ` / ${r.taskId}` : ''}${r.phase ? ` / phase ${r.phase}` : ''}`),
        `記録し直す: ${CLI} claim --role <role> [--task <id>] [--phase <n>]`,
      ].join('\n');
    }
    if (previous.length === 1) {
      const old = previous[0];
      const r = withLock(c, () => {
        const rec2 = { ...old, sessionId, pid: pid ?? old.pid, host: c.host, updatedAt: iso(c), adoptedFrom: old.sessionId };
        writeAtomic(recordFile(c, sessionId), rec2);
        rmSync(recordFile(c, old.sessionId), { force: true });
        return { status: 'ok', record: rec2 };
      });
      if (r.status !== 'ok') return `[session-recovery] 前のセッション ${old.sessionId} の記録を引き継げませんでした: ${r.note}`;
      rec = r.record;
      lines.push(`[session-recovery] 前のセッション (${old.sessionId}) の役割を引き継ぎました。別の作業なら \`${CLI} release\` で手放してください。`);
    }
  } else if (rec && pid && (rec.pid !== pid || rec.host !== c.host)) {
    // The same session id under a new process (a resume): the record now
    // belongs to that process.
    rec = { ...rec, pid, host: c.host, updatedAt: iso(c) };
    writeAtomic(recordFile(c, sessionId), rec);
  }
  if (!rec) return '';
  return [...lines, ...resumeLines(rec, source)].join('\n');
}

// ---- CLI ------------------------------------------------------------------

function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

export function cli(args, { env = process.env, stdin = readStdin, ownerPid = findOwnerPid } = {}) {
  const cmd = args[0];
  const sessionId = option(args, '--session') ?? env.CLAUDE_CODE_SESSION_ID ?? null;
  if (cmd === 'hook') {
    // A hook must never break a session start: every failure is silence.
    try {
      const input = stdin();
      const cwd = input.cwd ?? process.cwd();
      const dir = recoveryDir({ cwd, env });
      if (!dir) return { text: '' };
      return { text: hookText({ dir, sessionId: input.session_id ?? sessionId, cwd, source: input.source, pid: ownerPid() }) };
    } catch {
      return { text: '' };
    }
  }
  const dir = recoveryDir({ env });
  if (!dir) return { result: bad('not inside a git repository (set CROWI_RECOVERY_DIR to override)') };
  try {
    switch (cmd) {
      case 'claim': {
        const pidOpt = option(args, '--pid');
        return {
          result: claim({
            dir,
            sessionId,
            role: option(args, '--role'),
            taskId: option(args, '--task'),
            phase: option(args, '--phase'),
            next: option(args, '--next'),
            cwd: process.cwd(),
            pid: pidOpt ? Number(pidOpt) : ownerPid(),
          }),
        };
      }
      case 'release':
        return { result: release({ dir, sessionId }) };
      default:
        return { result: bad('usage: session-recovery.mjs claim|hook|release (see the header of this file)') };
    }
  } catch (e) {
    return { result: bad(e.message) };
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const r = cli(process.argv.slice(2));
  if ('text' in r) {
    if (r.text) process.stdout.write(`${r.text}\n`);
    process.exit(0);
  }
  process.stdout.write(`${JSON.stringify(r.result)}\n`);
  process.exit(r.result.status === 'ok' ? 0 : 1);
}
