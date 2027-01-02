import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Command } from 'commander';

import { createProgram } from '../cli';
import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';

const jsonResponse = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }) as Response;

const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
const originalFetch = global.fetch;
const GUIDELINES = '# Policy\n\n- stock vs flow\n';
let tmpRoot: string;
let stdout: jest.SpyInstance;
let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit?]>;

const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');

async function run(...args: string[]): Promise<void> {
  const program: Command = createProgram();
  const quiet = { writeOut: () => undefined, writeErr: () => undefined };
  program.exitOverride();
  program.configureOutput(quiet);
  for (const sub of program.commands) {
    sub.exitOverride();
    sub.configureOutput(quiet);
  }
  await program.parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-guidelines-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn(async (url: string) =>
    new URL(url).pathname.endsWith('/app/info') ? jsonResponse(200, { version: '1.0.0' }) : jsonResponse(200, { guidelines: GUIDELINES, source: 'custom' }),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:read' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  setRefreshHook(undefined);
});

describe('guidelines', () => {
  it('prints the Markdown text as is', async () => {
    await run('guidelines');
    expect(fetchMock.mock.calls.some((c) => new URL(c[0]).pathname.endsWith('/wiki-guidelines'))).toBe(true);
    expect(out()).toBe(`${GUIDELINES}\n`);
  });

  it('--json emits { guidelines, source }', async () => {
    await run('guidelines', '--json');
    expect(JSON.parse(out())).toEqual({ guidelines: GUIDELINES, source: 'custom' });
  });
});
