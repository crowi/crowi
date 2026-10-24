import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AccessChangePlanSchema } from '@crowi/api-contract';

import { execution, id, plan } from '../lib/access-change-fixtures';

const PLAN_ID = id(5);
const BIN = join(__dirname, '..', 'bin.ts');
const CWD = join(__dirname, '..', '..');

// Far above what the parent's stream buffer plus the kernel pipe buffer can hold, so a child that exits before the
// reader attaches loses data unless it let stdout drain.
const hugePlan = (over: Record<string, unknown>) => {
  const base = plan(over) as { details: { roleNames: Record<string, string> } };
  base.details.roleNames = { [id(2)]: 'r'.repeat(300 * 1024) };
  return base;
};

let tmpRoot: string;
let server: Server;
let body: unknown;
let bodyWritten: () => void;
let written: Promise<void>;

beforeEach(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-pipe-'));
  written = new Promise((resolve) => {
    bodyWritten = resolve;
  });
  server = createServer((req, res) => {
    if (req.url?.startsWith(`/api/access-change-plans/${PLAN_ID}/apply`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body), () => bodyWritten());
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function runApplyThroughPipe(): Promise<{ code: number | null; stdout: string }> {
  const { port } = server.address() as AddressInfo;
  // tsx's own entry point, so the real src/bin.ts runs without a build.
  const child = spawn(
    process.execPath,
    [require.resolve('tsx/cli'), BIN, '--url', `http://127.0.0.1:${port}`, '--token', 't', '--json', 'access', 'apply', PLAN_ID],
    {
      cwd: CWD,
      env: { ...process.env, XDG_CONFIG_HOME: tmpRoot, CROWI_PROFILE: '', CROWI_URL: '', CROWI_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  await written;
  // Attach the reader late: a process.exit right after the write would cut the DTO here.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  const code = await exited;
  return { code, stdout: Buffer.concat(chunks).toString('utf8') };
}

describe('access apply through a pipe', () => {
  it('keeps the whole pending DTO on stdout and exits 1', async () => {
    body = hugePlan({ state: 'executing', execution: execution({ outcome: 'pending', pendingReason: 'in-progress' }) });
    expect(JSON.stringify(body).length).toBeGreaterThan(256 * 1024);
    expect(() => AccessChangePlanSchema.parse(body)).not.toThrow();
    const { code, stdout } = await runApplyThroughPipe();
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toEqual(body);
  }, 30_000);

  it('exits 0 for an applied plan', async () => {
    body = hugePlan({ state: 'completed', execution: execution() });
    expect(() => AccessChangePlanSchema.parse(body)).not.toThrow();
    const { code, stdout } = await runApplyThroughPipe();
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(body);
  }, 30_000);
});
