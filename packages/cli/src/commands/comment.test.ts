import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Command } from 'commander';

import { createProgram } from '../cli';
import { upsertProfile } from '../lib/config';
import { CliError, EXIT, setRefreshHook } from '../lib/http';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  } as Response;
}

type Handler = (url: URL) => Response | Promise<Response>;

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit?]>;
let handler: Handler;
const originalFetch = global.fetch;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let tmpRoot: string;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');
const err = () => stderr.mock.calls.map((c) => String(c[0])).join('');

function buildProgram(): Command {
  const program = createProgram();
  const quiet = { writeOut: () => undefined, writeErr: () => undefined };
  program.exitOverride();
  program.configureOutput(quiet);
  for (const sub of program.commands) {
    sub.exitOverride();
    sub.configureOutput(quiet);
  }
  return program;
}

async function run(...args: string[]): Promise<void> {
  await buildProgram().parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-comment-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  handler = (url) => (url.pathname.endsWith('/app/info') ? jsonResponse(200, { version: '1.0.0' }) : jsonResponse(200, {}));
  fetchMock = jest.fn(async (url: string) => handler(new URL(url)));
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'comments:read pages:read' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  }
  global.fetch = originalFetch;
  stdout.mockRestore();
  stderr.mockRestore();
  setRefreshHook(undefined);
});

describe('comment list', () => {
  it('shows a deleted creator as (deleted user), and keeps ordinary and missing creators as before', async () => {
    handler = (url) => {
      if (url.pathname.endsWith('/app/info')) return jsonResponse(200, { version: '1.0.0' });
      if (url.pathname.endsWith('/pages')) return jsonResponse(200, { page: { _id: 'p1', path: '/a' } });
      return jsonResponse(200, {
        comments: [
          { _id: 'c1', comment: 'one', creator: { username: '', name: '', deleted: true } },
          { _id: 'c2', comment: 'two', creator: { username: 'alice', name: 'Alice' } },
          { _id: 'c3', comment: 'three', creator: null },
        ],
      });
    };
    await run('comment', 'list', '/a');
    expect(out().split('\n').filter(Boolean)).toEqual(['(deleted user): one', 'alice: two', '(unknown): three']);
  });
});
