import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Command } from 'commander';

import { createProgram } from '../cli';
import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { registerToc } from './toc';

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
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-toc-'));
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

const TOC = [
  { level: 1, text: 'Top', anchorId: 'top' },
  { level: 2, text: 'Setext\n heading <b>x</b>', anchorId: 'setext-heading-x' },
];

const pageBody = (revision: Record<string, unknown> = {}, page: Record<string, unknown> = {}) => ({
  page: { _id: 'p1', path: '/a', revision: { _id: 'r1', body: 'x', meta: { toc: TOC }, ...revision }, ...page },
});

async function run(args: string[], response: unknown = pageBody()): Promise<string> {
  fetchMock.mockResolvedValueOnce(jsonResponse(200, response));
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerToc(program);
  await program.parseAsync(args, { from: 'user' });
  const out = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
  stdout.mockClear();
  return out;
}

describe('crowi toc', () => {
  it('prints one anchorId<TAB>#-depth label line per heading, with inline html and line breaks tidied (AC-13)', async () => {
    expect(await run(['toc', '/a'])).toBe('top\t# Top\nsetext-heading-x\t## Setext heading x\n');
  });

  it('--json carries the cleaned entries with their anchorId (AC-13)', async () => {
    const out = JSON.parse(await run(['--json', 'toc', '/a']));
    expect(out).toEqual({
      path: '/a',
      pageId: 'p1',
      revisionId: 'r1',
      toc: [
        { level: 1, text: 'Top', anchorId: 'top' },
        { level: 2, text: 'Setext heading x', anchorId: 'setext-heading-x' },
      ],
    });
  });

  it('prints nothing for a page without headings (AC-13)', async () => {
    expect(await run(['toc', '/a'], pageBody({ meta: { toc: [] } }))).toBe('');
    expect(await run(['toc', '/a'], pageBody({ meta: undefined }))).toBe('');
  });

  it('refuses an artifact page with exit 6 and writes nothing to stdout (AC-14)', async () => {
    await expect(run(['toc', '/a'], pageBody({ contentType: 'artifact' }))).rejects.toMatchObject({
      exitCode: 6,
      message: 'toc is not available for an artifact (HTML) page',
    });
    expect(stdout).not.toHaveBeenCalled();
    stdout.mockClear();
    await expect(run(['toc', '/a'], pageBody({ contentType: undefined }, { contentType: 'artifact' }))).rejects.toMatchObject({ exitCode: 6 });
  });

  it('sends --revision as revision_id and reads the page reference from stdin for `-` (AC-16)', async () => {
    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from('\n  /from/stdin  \n/second\n')]), configurable: true });
    await run(['toc', '-', '--revision', 'rev9']);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe('/api/pages');
    expect(Object.fromEntries(url.searchParams)).toEqual({ path: '/from/stdin', revision_id: 'rev9' });
  });
});

describe('crowi get is unchanged by toc / section being registered (AC-20)', () => {
  it('still prints the body, and --json still has no toc key', async () => {
    const program = createProgram();
    program.exitOverride();
    const names = program.commands.map((command) => command.name());
    expect(names).toEqual(expect.arrayContaining(['get', 'cat', 'toc', 'section']));

    fetchMock.mockResolvedValue(jsonResponse(200, pageBody({ body: 'hello\n' })));
    await program.parseAsync(['--profile', 'work', 'get', '/a'], { from: 'user' });
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toBe('hello\n');
    stdout.mockClear();

    const jsonProgram = createProgram();
    jsonProgram.exitOverride();
    await jsonProgram.parseAsync(['--profile', 'work', '--json', 'get', '/a'], { from: 'user' });
    const out = JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(''));
    expect(out.body).toBe('hello\n');
    expect(out).not.toHaveProperty('toc');
  });
});
