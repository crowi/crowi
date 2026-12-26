import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { registerSection } from './section';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}

let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
const originalFetch = global.fetch;
const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
let stdout: jest.SpyInstance;
let fetchMock: jest.Mock;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-section-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:read' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  global.fetch = originalFetch;
  if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
  stdout.mockRestore();
  setRefreshHook(undefined);
});

const SECTION = {
  section: { pageId: 'p1', path: '/a', revisionId: 'r1', anchorId: 'alpha', level: 2, text: 'Alpha <b>x</b>', body: '## Alpha <b>x</b>\ntext' },
};

async function run(args: string[], status = 200, response: unknown = SECTION): Promise<string> {
  fetchMock.mockResolvedValueOnce(jsonResponse(status, response));
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerSection(program);
  await program.parseAsync(args, { from: 'user' });
  const out = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
  stdout.mockClear();
  return out;
}

describe('crowi section', () => {
  it('prints the section body alone with one trailing newline (AC-15)', async () => {
    expect(await run(['section', '/a', 'alpha'])).toBe('## Alpha <b>x</b>\ntext\n');
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe('/api/pages/section');
    expect(Object.fromEntries(url.searchParams)).toEqual({ path: '/a', anchor: 'alpha' });
  });

  it('--json carries the metadata with the heading text tidied (AC-15)', async () => {
    expect(JSON.parse(await run(['--json', 'section', '/a', 'alpha']))).toEqual({
      path: '/a',
      pageId: 'p1',
      revisionId: 'r1',
      anchorId: 'alpha',
      level: 2,
      text: 'Alpha x',
      body: '## Alpha <b>x</b>\ntext',
    });
  });

  it('exits 4 for a missing section and 6 for an artifact page (AC-15)', async () => {
    await expect(run(['section', '/a', 'nope'], 404, { error: { code: 'PAGE_SECTION_NOT_FOUND', message: 'Section not found' } })).rejects.toMatchObject({
      exitCode: 4,
      apiCode: 'PAGE_SECTION_NOT_FOUND',
    });
    await expect(
      run(['section', '/a', 'x'], 422, { error: { code: 'PAGE_CONTENT_TYPE_UNSUPPORTED', message: 'Sections are not available for artifact (HTML) pages' } }),
    ).rejects.toMatchObject({ exitCode: 6, apiCode: 'PAGE_CONTENT_TYPE_UNSUPPORTED' });
  });

  it('uses a page id as page_id, adds --revision, and reads the reference from stdin for `-` (AC-16)', async () => {
    await run(['section', '0123456789abcdef01234567', 'alpha', '--revision', 'rev9']);
    expect(Object.fromEntries(new URL(String(fetchMock.mock.calls[0][0])).searchParams)).toEqual({
      page_id: '0123456789abcdef01234567',
      revision_id: 'rev9',
      anchor: 'alpha',
    });

    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from('\n/from/stdin\n')]), configurable: true });
    await run(['section', '-', 'alpha']);
    expect(Object.fromEntries(new URL(String(fetchMock.mock.calls[1][0])).searchParams)).toEqual({ path: '/from/stdin', anchor: 'alpha' });
  });

  it('rejects an empty anchor before any request (AC-15)', async () => {
    await expect(run(['section', '/a', ''])).rejects.toMatchObject({ exitCode: 6 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
