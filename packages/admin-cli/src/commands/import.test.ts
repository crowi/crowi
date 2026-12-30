import { constants, promises as fs } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

import {
  type ImportCommand,
  type ImportDeps,
  type ImportReportIo,
  type ImportSourceApi,
  parseImportInvocation,
  runImport,
  runImportInvocation,
} from './import';
import { createImportWriter, type ImportPrepareTrialSnapshot, suppressProcessOutput } from './import-runtime';

const argv = (...args: string[]) => ['node', 'crowi-admin', 'import', ...args];

class Sink extends Writable {
  text = '';
  _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.text += chunk.toString('utf8');
    done();
  }
}

type Result = Awaited<ReturnType<ImportSourceApi['execute']>>;

const done = (overrides: Partial<Result['output']> = {}): Result => ({
  output: { version: 1, command: 'sources', outcome: 'done', code: 'import.cli.done', report: {}, restartAllowed: false, nextAction: null, ...overrides },
  humanText: 'crowi-admin: import sources\ndone',
});

function harness(execute: ImportSourceApi['execute'] = async () => done()) {
  const out = new Sink();
  const err = new Sink();
  const sigint = new Set<() => void>();
  const api = { execute: jest.fn(execute), parseCredentials: jest.fn((): Record<string, string> => ({})) };
  const deps: ImportDeps = {
    cwd: tmpdir(),
    env: {},
    loadSource: jest.fn(() => api),
    loadTarget: jest.fn(() => ({ execute: api.execute })),
    stdin: new PassThrough(),
    out,
    err,
    onSigint: (listener) => {
      sigint.add(listener);
      return () => sigint.delete(listener);
    },
  };
  const interrupt = () => {
    for (const listener of sigint) listener();
  };
  return { out, err, deps, api, sigint, interrupt };
}

const sources: ImportCommand = { action: 'sources', json: true, lang: 'en' };
const prepare = (credentialsFile: string): ImportCommand => ({
  action: 'prepare',
  mode: 'new',
  json: true,
  lang: 'en',
  source: 's',
  dir: 'out',
  inputKind: 'directory',
  input: 'in',
  credentialsFile,
});

describe('parseImportInvocation', () => {
  test('reads each command and its options', () => {
    expect(parseImportInvocation(argv('sources'))).toEqual({ kind: 'command', command: { action: 'sources', json: false, lang: 'en' } });
    expect(parseImportInvocation(argv('check', 'dir', '--lang', 'ja', '--json'))).toEqual({
      kind: 'command',
      command: { action: 'check', dir: 'dir', json: true, lang: 'ja' },
    });
    expect(parseImportInvocation(argv('prepare', 's', '--out', 'o', '--input-kind', 'api', '--input=https://x', '--resume'))).toEqual({
      kind: 'command',
      command: { action: 'prepare', mode: 'resume', source: 's', dir: 'o', inputKind: 'api', input: 'https://x', json: false, lang: 'en' },
    });
    expect(parseImportInvocation(argv('prepare', '--out', 'o', '--recover-seal'))).toMatchObject({ command: { mode: 'recover-seal', dir: 'o' } });
  });

  test('an option that takes --json as its value does not turn JSON on', () => {
    expect(parseImportInvocation(argv('prepare', '--out', '--json', '--recover-seal'))).toMatchObject({
      command: { dir: '--json', json: false },
    });
  });

  const source = ['prepare', 's', '--out', 'o', '--input-kind', 'directory', '--input', 'i'];
  test.each<[string, string[]]>([
    ['no subcommand', []],
    ['an unknown subcommand', ['undo']],
    ['plan without a directory', ['plan', '--mapping', 'm', '--out', 'o']],
    ['plan without --mapping', ['plan', 'd', '--out', 'o']],
    ['plan without --out', ['plan', 'd', '--mapping', 'm']],
    ['plan with neither output', ['plan', 'd']],
    ['--write-mapping with --out', ['plan', 'd', '--write-mapping', 'w', '--out', 'o']],
    ['a repeated --mapping', ['plan', 'd', '--mapping', 'a', '--mapping', 'b', '--out', 'o']],
    ['a missing directory', ['check']],
    ['two directories', ['check', 'a', 'b']],
    ['an unknown option', ['sources', '--force']],
    ['a repeated option', [...source, '--input', 'j']],
    ['a repeated switch', ['sources', '--json', '--json']],
    ['an empty value', [...source, '--selection', '']],
    ['an empty positional', ['check', '']],
    ['an unknown language', ['sources', '--lang', 'fr']],
    ['no --out', ['prepare', 's', '--input-kind', 'directory', '--input', 'i']],
    ['no source', ['prepare', '--out', 'o', '--input-kind', 'directory', '--input', 'i']],
    ['no input kind', ['prepare', 's', '--out', 'o', '--input', 'i']],
    ['an unknown input kind', ['prepare', 's', '--out', 'o', '--input-kind', 'ftp', '--input', 'i']],
    ['no input', ['prepare', 's', '--out', 'o', '--input-kind', 'directory']],
    ['a source with --recover-seal', ['prepare', 's', '--out', 'o', '--recover-seal']],
    ['an input with --recover-seal', ['prepare', '--out', 'o', '--recover-seal', '--input', 'i']],
    ['--resume with --recover-seal', ['prepare', '--out', 'o', '--recover-seal', '--resume']],
    ['credentials with --recover-seal', ['prepare', '--out', 'o', '--recover-seal', '--credentials', '-']],
  ])('refuses %s', (_name, args) => {
    expect(parseImportInvocation(argv(...args))).toMatchObject({ kind: 'syntax' });
  });

  test('reads the two forms of plan', () => {
    expect(parseImportInvocation(argv('plan', 'd', '--mapping', 'm', '--out', 'o'))).toMatchObject({
      command: { action: 'plan', dir: 'd', mappingFile: 'm', outFile: 'o' },
    });
    expect(parseImportInvocation(argv('plan', 'd', '--write-mapping', 'w', '--mapping', 'm'))).toMatchObject({
      command: { action: 'plan', dir: 'd', starterFile: 'w', mappingFile: 'm' },
    });
  });

  const digest = 'a'.repeat(64);

  test('reads apply and verify', () => {
    expect(parseImportInvocation(argv('apply', 'd', '--plan', 'p', '--accept', digest))).toEqual({
      kind: 'command',
      command: { action: 'apply', dir: 'd', planFile: 'p', acceptedDigest: digest, yes: false, json: false, lang: 'en' },
    });
    expect(parseImportInvocation(argv('apply', 'd', `--plan=p`, '--accept', digest, '--yes', '--json', '--lang', 'ja'))).toMatchObject({
      command: { action: 'apply', yes: true, json: true, lang: 'ja' },
    });
    expect(parseImportInvocation(argv('verify', 'd', '--plan', 'p'))).toEqual({
      kind: 'command',
      command: { action: 'verify', dir: 'd', planFile: 'p', json: false, lang: 'en' },
    });
  });

  test.each<[string, string[]]>([
    ['apply without a directory', ['apply', '--plan', 'p', '--accept', digest]],
    ['apply without --plan', ['apply', 'd', '--accept', digest]],
    ['apply without --accept', ['apply', 'd', '--plan', 'p']],
    ['a SHA-256 in upper case', ['apply', 'd', '--plan', 'p', '--accept', 'A'.repeat(64)]],
    ['a short SHA-256', ['apply', 'd', '--plan', 'p', '--accept', 'a'.repeat(63)]],
    ['a repeated --accept', ['apply', 'd', '--plan', 'p', '--accept', digest, '--accept', digest]],
    ['a repeated --plan', ['verify', 'd', '--plan', 'p', '--plan', 'p']],
    ['verify without --plan', ['verify', 'd']],
    ['verify with --accept', ['verify', 'd', '--plan', 'p', '--accept', digest]],
    ['verify with --yes', ['verify', 'd', '--plan', 'p', '--yes']],
    ['two directories', ['verify', 'a', 'b', '--plan', 'p']],
  ])('refuses %s', (_name, args) => {
    expect(parseImportInvocation(argv(...args))).toMatchObject({ kind: 'syntax' });
  });

  const runId = '65f0000000000000000000a1';
  const token = '0b7c1f9e-1111-4222-8333-944455566677';
  test.each<[string, string[]]>([
    ['status with a bad run ID', ['status', '--run', 'xyz']],
    ['recover without --run', ['recover', '--token', token]],
    ['recover without --token', ['recover', '--run', runId]],
    ['recover with a bad token', ['recover', '--run', runId, '--token', 'abc']],
    ['discard without --run', ['discard']],
    ['a repeated --yes', ['discard', '--run', runId, '--yes', '--yes']],
    ['a repeated --run', ['status', '--run', runId, '--run', runId]],
    ['a positional', ['discard', runId]],
    ['--yes on status', ['status', '--yes']],
  ])('refuses %s', (_name, args) => {
    expect(parseImportInvocation(argv(...args))).toMatchObject({ kind: 'syntax' });
  });

  test('reads the commands on run records, in lower case', () => {
    expect(parseImportInvocation(argv('status'))).toEqual({ kind: 'command', command: { action: 'status', json: false, lang: 'en' } });
    expect(parseImportInvocation(argv('status', '--run', runId.toUpperCase(), '--json'))).toMatchObject({ command: { runId, json: true } });
    expect(parseImportInvocation(argv('recover', '--run', runId, '--token', token.toUpperCase()))).toEqual({
      kind: 'command',
      command: { action: 'recover', json: false, lang: 'en', runId, token, yes: false },
    });
    expect(parseImportInvocation(argv('discard', '--run', runId, '--yes', '--lang', 'ja'))).toEqual({
      kind: 'command',
      command: { action: 'discard', json: false, lang: 'ja', runId, yes: true },
    });
  });

  test('help is commander text for the command asked about', () => {
    expect(parseImportInvocation(argv('prepare', '--help'))).toEqual({ kind: 'help', text: expect.stringContaining('--recover-seal') });
    expect(parseImportInvocation(argv('--help'))).toEqual({ kind: 'help', text: expect.stringContaining('sources') });
  });

  test('an argument error is one JSON value without the arguments, and loads nothing', async () => {
    const { deps, out } = harness();
    expect(await runImportInvocation(parseImportInvocation(argv('check', 'SENTINEL-a', 'SENTINEL-b', '--json')), deps)).toBe(2);
    expect(JSON.parse(out.text)).toEqual({
      version: 1,
      command: 'check',
      outcome: 'invalid',
      code: 'import.cli.invalid_input',
      report: null,
      restartAllowed: false,
      nextAction: null,
    });
    expect(out.text).not.toContain('SENTINEL');
    expect(deps.loadSource).not.toHaveBeenCalled();
  });

  test('an argument error for people names the command and how to get help, in either language', async () => {
    for (const [lang, expected] of [
      ['en', 'Next: See `crowi-admin import check --help`.'],
      ['ja', '次に行うこと: `crowi-admin import check --help` を確かめてください。'],
    ]) {
      const { deps, out } = harness();
      await runImportInvocation(parseImportInvocation(argv('check', '--lang', lang)), deps);
      expect(out.text).toMatch(/^crowi-admin: import check\n/);
      expect(out.text).toContain(expected);
    }
  });

  test('help loads nothing', async () => {
    const { deps, out } = harness();
    expect(await runImportInvocation(parseImportInvocation(argv('check', '--help')), deps)).toBe(0);
    expect(out.text).toContain('Usage: crowi-admin import check');
    expect(deps.loadSource).not.toHaveBeenCalled();
  });
});

describe('runImport', () => {
  test('plan runs the target module with the command and exits 3 when decisions are missing', async () => {
    const { deps, api } = harness(async () => done({ command: 'plan', outcome: 'decisions-needed' }));
    const command: ImportCommand = { action: 'plan', json: true, lang: 'en', dir: 'd', starterFile: 'w' };
    expect(await runImport(command, deps)).toBe(3);
    expect(deps.loadTarget).toHaveBeenCalledTimes(1);
    expect(deps.loadSource).not.toHaveBeenCalled();
    expect(api.execute).toHaveBeenCalledWith(command, expect.objectContaining({ cwd: deps.cwd }));
  });

  test('a target module that cannot be loaded is a failure', async () => {
    const { deps } = harness();
    deps.loadTarget = () => {
      throw new Error('no api');
    };
    expect(await runImport({ action: 'plan', json: true, lang: 'en', dir: 'd', mappingFile: 'm', outFile: 'o' }, deps)).toBe(1);
  });

  test.each([
    ['done', 0],
    ['failed', 1],
    ['invalid', 2],
    ['interrupted', 130],
  ] as const)('an outcome of %s exits %d and writes one JSON value', async (outcome, exit) => {
    const { deps, out } = harness(async () => done({ outcome, report: { rows: [{ a: 1 }, { b: null }], left: undefined } }));
    expect(await runImport(sources, deps)).toBe(exit);
    expect(out.text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(out.text).report).toEqual({ rows: [{ a: 1 }, { b: null }] });
  });

  test('silences both streams while the command runs, keeps the callbacks and restores them', async () => {
    const { deps, out, err } = harness();
    const write = out.write;
    let called = false;
    deps.loadSource = () => ({
      parseCredentials: () => ({}),
      execute: async () => {
        out.write('noise');
        err.write('noise', () => (called = true));
        await new Promise((resolve) => setImmediate(resolve));
        return done();
      },
    });
    await runImport(sources, deps);
    expect(called).toBe(true);
    expect(out.text).not.toContain('noise');
    expect(err.text).toBe('');
    expect(out.write).toBe(write);
    expect(Object.prototype.hasOwnProperty.call(out, 'write')).toBe(false);
  });

  test('writes progress at each stage and at most once a second otherwise', async () => {
    const now = jest.spyOn(Date, 'now');
    const { deps, err } = harness(async (_command, context) => {
      for (const [time, stage, count] of [
        [1000, 'read', 1],
        [1500, 'read', 2],
        [2100, 'read', 3],
        [2200, 'validate', 0],
      ] as const) {
        now.mockReturnValue(time);
        context.progress(stage, count);
      }
      return done();
    });
    await runImport(sources, deps);
    now.mockRestore();
    expect(err.text).toBe('crowi-admin: import progress: read 1\ncrowi-admin: import progress: read 3\ncrowi-admin: import progress: validate 0\n');
  });

  test('a module that cannot be loaded, or a command that throws, fails without the message', async () => {
    const thrown = () => {
      throw new Error('SENTINEL-message');
    };
    for (const break_ of [
      (deps: ImportDeps) => (deps.loadSource = thrown),
      (deps: ImportDeps) => (deps.loadSource = () => ({ execute: async () => thrown(), parseCredentials: () => ({}) })),
    ]) {
      const { deps, out, err } = harness();
      break_(deps);
      expect(await runImport(sources, deps)).toBe(1);
      expect(JSON.parse(out.text)).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
      expect(out.text + err.text).not.toContain('SENTINEL');
    }
  });

  test('an error thrown outside the command aborts it and fails', async () => {
    let crash = () => {};
    const { deps, out } = harness(async (_command, context) => {
      crash();
      expect(context.signal.aborted).toBe(true);
      return done();
    });
    deps.onCrash = (listener) => {
      crash = listener;
      return () => {};
    };
    expect(await runImport(sources, deps)).toBe(1);
    expect(JSON.parse(out.text).outcome).toBe('failed');
  });

  test('a Ctrl-C after the command finished does not change the result', async () => {
    const { deps, interrupt, sigint } = harness(async () => done());
    deps.out = new Writable({
      write(_chunk, _encoding, callback) {
        interrupt();
        callback();
      },
    });
    expect(await runImport(sources, deps)).toBe(0);
    expect(sigint.size).toBe(0);
  });

  test('a closed reader ends the writing and keeps the exit code', async () => {
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback(new Error('EPIPE')) });
    const writer = createImportWriter(stream, stream.write.bind(stream) as never);
    await writer.write('a');
    await writer.write('b');
    writer.detach();
    const { deps } = harness();
    deps.out = new Writable({ write: (_chunk, _encoding, callback) => callback(new Error('EPIPE')) });
    expect(await runImport(sources, deps)).toBe(0);
  });

  test('the silenced write calls the callback wherever it is passed', async () => {
    const stream = new Sink();
    const silenced = suppressProcessOutput(stream, new Sink());
    const calls: string[] = [];
    stream.write('a', () => calls.push('second'));
    stream.write('a', 'utf8', () => calls.push('third'));
    await new Promise((resolve) => setImmediate(resolve));
    silenced.restore();
    expect(calls).toEqual(['second', 'third']);
    expect(stream.text).toBe('');
  });
});

describe('confirming a change to a run record', () => {
  const discard = (overrides: { yes?: boolean; json?: boolean; lang?: 'en' | 'ja' } = {}): ImportCommand => ({
    action: 'discard',
    json: false,
    lang: 'en',
    runId: '65f0000000000000000000a1',
    yes: false,
    ...overrides,
  });
  const summary = 'SUMMARY';
  const question = 'QUESTION [y/N]';

  /** A harness whose target asks once and reports the answer it got. */
  function asking(terminal = true) {
    const answers: boolean[] = [];
    const made = harness(async (_command, context) => {
      answers.push((await context.confirm?.(summary, question)) === true);
      return done({ outcome: context.signal.aborted ? 'interrupted' : 'done' });
    });
    const stdin = made.deps.stdin as PassThrough & { isTTY?: boolean };
    stdin.isTTY = terminal;
    return { ...made, stdin, answers };
  }

  test.each([
    ['y\n', true],
    [' YES \r\n', true],
    ['n\n', false],
    ['\n', false],
    ['yess\n', false],
    ['y'.repeat(1025), false],
  ])('an answer of %j approves: %s', async (typed, approved) => {
    const { deps, err, stdin, answers } = asking();
    const running = runImport(discard(), deps);
    stdin.write(typed);
    await running;
    expect(answers).toEqual([approved]);
    expect(err.text).toBe(`${summary}\n${question} `);
    expect(stdin.isPaused()).toBe(true);
  });

  test('an input that ends without a line does not approve', async () => {
    const { deps, stdin, answers } = asking();
    const running = runImport(discard(), deps);
    stdin.end('y');
    await running;
    expect(answers).toEqual([false]);
  });

  test('--yes shows the summary and asks nothing, also with --json and no terminal', async () => {
    const { deps, err, out, answers } = asking(false);
    expect(await runImport(discard({ yes: true, json: true }), deps)).toBe(0);
    expect(answers).toEqual([true]);
    expect(err.text).toBe(`${summary}\n`);
    expect(JSON.parse(out.text).outcome).toBe('done');
  });

  test.each([
    ['an input that is not a terminal', false, false, 'en'],
    ['an input that is not a terminal (Japanese)', false, false, 'ja'],
    ['--json', true, true, 'en'],
  ] as const)('without --yes, %s is refused before the target module loads', async (_name, terminal, json, lang) => {
    const { deps, out } = asking(terminal);
    expect(await runImport(discard({ json, lang }), deps)).toBe(2);
    expect(deps.loadTarget).not.toHaveBeenCalled();
    if (json) expect(JSON.parse(out.text)).toMatchObject({ outcome: 'invalid', code: 'import.cli.invalid_input', report: null });
    else {
      expect(out.text).toBe(
        lang === 'ja'
          ? 'crowi-admin: import discard\n端末で確認できないため、何も変えていません。\ncode: import.cli.invalid_input\n次に行うこと: `crowi-admin import status --run <id>` で内容を確かめてから、--yes を付けて実行してください。\n'
          : 'crowi-admin: import discard\nCannot ask for confirmation here. Nothing was changed.\ncode: import.cli.invalid_input\nNext: check the run with `crowi-admin import status --run <id>`, then run the command with --yes.\n',
      );
    }
  });

  test('status needs no terminal and gives nothing to confirm', async () => {
    const { deps, api } = harness();
    expect(await runImport({ action: 'status', json: true, lang: 'en' }, deps)).toBe(0);
    expect(deps.loadTarget).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ confirm: expect.anything() }));
  });

  test('a Ctrl-C while the answer is awaited is not an approval and releases the listeners', async () => {
    const { deps, err, stdin, answers, sigint, interrupt } = asking();
    const running = runImport(discard(), deps);
    while (!err.text.endsWith(`${question} `)) await new Promise((resolve) => setImmediate(resolve));
    interrupt();
    expect(await running).toBe(130);
    expect(answers).toEqual([false]);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.isPaused()).toBe(true);
    expect(sigint.size).toBe(0);
  });
});

describe('apply and verify', () => {
  const apply = (overrides: { yes?: boolean; json?: boolean; lang?: 'en' | 'ja' } = {}): ImportCommand => ({
    action: 'apply',
    json: false,
    lang: 'en',
    dir: 'd',
    planFile: 'p',
    acceptedDigest: 'a'.repeat(64),
    yes: false,
    ...overrides,
  });

  test.each([
    ['an input that is not a terminal', false, false, 'en'],
    ['an input that is not a terminal (Japanese)', false, false, 'ja'],
    ['--json', true, true, 'en'],
  ] as const)('apply without --yes, %s is refused before the target module loads', async (_name, terminal, json, lang) => {
    const { deps, out } = harness();
    (deps.stdin as PassThrough & { isTTY?: boolean }).isTTY = terminal;
    expect(await runImport(apply({ json, lang }), deps)).toBe(2);
    expect(deps.loadTarget).not.toHaveBeenCalled();
    if (json) expect(JSON.parse(out.text)).toMatchObject({ command: 'apply', outcome: 'invalid', code: 'import.cli.invalid_input', report: null });
    else {
      expect(out.text).toBe(
        lang === 'ja'
          ? 'crowi-admin: import apply\n端末で確認できないため、何も変えていません。\ncode: import.cli.invalid_input\n次に行うこと: 停止とバックアップを確かめてから、--yes を付けて実行してください。\n'
          : 'crowi-admin: import apply\nCannot ask for confirmation here. Nothing was changed.\ncode: import.cli.invalid_input\nNext: Check that the writers are stopped and the backup exists, then run the command with --yes.\n',
      );
    }
  });

  test('apply is given a confirmation and a line writer; verify neither, and needs no terminal', async () => {
    const applied = harness();
    expect(await runImport(apply({ yes: true }), applied.deps)).toBe(0);
    expect(applied.api.execute).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ confirm: expect.any(Function), line: expect.any(Function) }));

    const verified = harness();
    expect(await runImport({ action: 'verify', json: true, lang: 'en', dir: 'd', planFile: 'p' }, verified.deps)).toBe(0);
    expect(verified.deps.loadTarget).toHaveBeenCalledTimes(1);
    expect(verified.deps.loadSource).not.toHaveBeenCalled();
    const context = verified.api.execute.mock.calls[0][1];
    expect(context.confirm).toBeUndefined();
    expect(context.line).toBeUndefined();
  });

  test('a line goes to standard error also with --json, and standard output stays one JSON value', async () => {
    const { deps, out, err } = harness(async (_command, context) => {
      context.line?.('Writing: 1 of 3 steps');
      return done({ command: 'apply' });
    });
    expect(await runImport(apply({ yes: true, json: true }), deps)).toBe(0);
    expect(err.text).toBe('Writing: 1 of 3 steps\n');
    expect(JSON.parse(out.text)).toMatchObject({ command: 'apply', outcome: 'done' });
  });

  test('a Ctrl-C while apply awaits the answer exits 130', async () => {
    const { deps, err, sigint, interrupt } = harness(async (_command, context) => {
      const approved = await context.confirm?.('SUMMARY', 'QUESTION');
      expect(approved).toBe(false);
      return done({ command: 'apply', outcome: context.signal.aborted ? 'interrupted' : 'invalid' });
    });
    (deps.stdin as PassThrough & { isTTY?: boolean }).isTTY = true;
    const running = runImport(apply(), deps);
    while (!err.text.endsWith('QUESTION ')) await new Promise((resolve) => setImmediate(resolve));
    interrupt();
    expect(await running).toBe(130);
    expect(sigint.size).toBe(0);
  });
});

describe('credentials', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'import-credentials-'));
    await writeFile(path.join(dir, 'private'), '{"token":"t"}', { mode: 0o600 });
    await writeFile(path.join(dir, 'open'), '{"token":"t"}');
    await chmod(path.join(dir, 'open'), 0o644);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test('the source module parses them and answers by name', async () => {
    const { deps, api } = harness(async (_command, context) => {
      expect(await context.credentials?.('token')).toBe('t');
      expect(await context.credentials?.('constructor')).toBeUndefined();
      return done();
    });
    api.parseCredentials.mockReturnValue({ token: 't' });
    expect(await runImport(prepare(path.join(dir, 'private')), deps)).toBe(0);
    expect(api.parseCredentials).toHaveBeenCalledWith(Buffer.from('{"token":"t"}'));
  });

  test('a file others can read is refused before the module loads', async () => {
    const { deps, out } = harness();
    expect(await runImport(prepare(path.join(dir, 'open')), deps)).toBe(2);
    expect(JSON.parse(out.text).code).toBe('import.cli.invalid_input');
    expect(deps.loadSource).not.toHaveBeenCalled();
  });

  test('a Ctrl-C while the file is read closes it, removes the listener and runs nothing', async () => {
    const { deps, api, out, sigint, interrupt } = harness();
    const open = fs.open;
    const closed = jest.fn();
    const spy = jest.spyOn(fs, 'open').mockImplementation(async (file, flags) => {
      const handle = await open(file, flags ?? constants.O_RDONLY);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        closed();
        await close();
      };
      interrupt();
      return handle;
    });
    expect(await runImport(prepare(path.join(dir, 'private')), deps)).toBe(130);
    spy.mockRestore();
    expect(JSON.parse(out.text)).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted' });
    expect(closed).toHaveBeenCalled();
    expect(sigint.size).toBe(0);
    expect(api.execute).not.toHaveBeenCalled();
  });

  test('a Ctrl-C while standard input is read stops waiting for it', async () => {
    const { deps, api, sigint, interrupt } = harness();
    const stdin = deps.stdin as PassThrough;
    const running = runImport(prepare('-'), deps);
    stdin.write('{"token":');
    interrupt();
    expect(await running).toBe(130);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.isPaused()).toBe(true);
    expect(sigint.size).toBe(0);
    expect(api.execute).not.toHaveBeenCalled();
  });
});

describe('prepare --report-out', () => {
  let dir: string;
  let sequence = 0;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'import-report-'));
    await writeFile(path.join(dir, 'open-credentials'), '{}');
    await chmod(path.join(dir, 'open-credentials'), 0o644);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const nextName = () => {
    sequence += 1;
    return `report-${sequence}.json`;
  };
  const command = (overrides: Record<string, unknown> = {}): ImportCommand =>
    ({
      action: 'prepare',
      mode: 'new',
      json: true,
      lang: 'en',
      source: 's',
      dir: 'out',
      inputKind: 'directory',
      input: 'in',
      ...overrides,
    }) as ImportCommand;

  const prepared = (overrides: Partial<Result['output']> = {}) => done({ command: 'prepare', ...overrides });

  const trialOf =
    (extra: Partial<ReturnType<ImportPrepareTrialSnapshot>> = {}): ImportPrepareTrialSnapshot =>
    (end) => ({ report: { format: 'crowi-import-trial-report', cli: 'other', ...end }, hiddenPlugin: null, unlisted: [], ...extra });

  /** A harness in the temporary directory whose source registers `snapshot`, when there is one. */
  function reporting(result: Result = prepared(), snapshot: ImportPrepareTrialSnapshot | null = trialOf()) {
    const made = harness(async (_command, context) => {
      if (snapshot) context.trial?.(snapshot);
      return result;
    });
    made.deps.cwd = dir;
    return made;
  }

  const readReport = async (name: string) => JSON.parse(await readFile(path.join(dir, name), 'utf8'));

  const MINIMAL_KEYS = [
    'format',
    'version',
    'crowi',
    'cli',
    'node',
    'os',
    'plugin',
    'source',
    'mode',
    'outcome',
    'code',
    'stage',
    'failureStream',
    'stages',
    'phases',
    'lastPhase',
    'lastRequest',
    'records',
    'blobs',
    'bundle',
    'capabilities',
    'checkDiagnostics',
    'diagnostics',
    'validationIssues',
    'validationIssuesTruncated',
    'requests',
    'shapes',
    'conversions',
    'invalidEvents',
    'crash',
  ];

  const expectMinimal = async (name: string, outcome: string, code: string) => {
    const report = await readReport(name);
    expect(Object.keys(report)).toEqual(MINIMAL_KEYS);
    expect(report).toMatchObject({
      format: 'crowi-import-trial-report',
      version: 1,
      crowi: null,
      plugin: null,
      source: null,
      mode: 'new',
      outcome,
      code,
      stage: 'setup',
      failureStream: null,
      records: { person: 0, page: 0, diagnostic: 0 },
      blobs: 0,
      bundle: null,
      capabilities: null,
      validationIssuesTruncated: false,
      requests: [],
      crash: null,
    });
    expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
  };

  test.each<[string, string[]]>([
    ['a new extraction', ['prepare', 's', '--out', 'o', '--input-kind', 'directory', '--input', 'i']],
    ['--resume', ['prepare', 's', '--out', 'o', '--input-kind', 'directory', '--input', 'i', '--resume']],
    ['--recover-seal', ['prepare', '--out', 'o', '--recover-seal']],
  ])('is read with %s', (_name, args) => {
    expect(parseImportInvocation(argv(...args, '--report-out', 'r.json'))).toMatchObject({ command: { reportFile: 'r.json' } });
    expect(parseImportInvocation(argv(...args))).toMatchObject({ kind: 'command' });
    expect(parseImportInvocation(argv(...args))).not.toHaveProperty('command.reportFile');
  });

  test.each<[string, string[]]>([
    ['standard output', ['--report-out', '-']],
    ['the output directory', ['--report-out', 'o']],
    ['the output directory spelled differently', ['--report-out', './x/../o/']],
    ['a file in the output directory', ['--report-out', 'o/sub/report.json']],
    ['two files', ['--report-out', 'a', '--report-out', 'b']],
    ['an empty value', ['--report-out', '']],
  ])('refuses %s', (_name, option) => {
    expect(parseImportInvocation(argv('prepare', 's', '--out', 'o', '--input-kind', 'directory', '--input', 'i', ...option))).toMatchObject({
      kind: 'syntax',
    });
  });

  test('accepts a sibling whose name starts like the output directory, and no other command takes it', () => {
    expect(parseImportInvocation(argv('prepare', '--out', 'o', '--recover-seal', '--report-out', 'o.json'))).toMatchObject({ kind: 'command' });
    expect(parseImportInvocation(argv('check', 'd', '--report-out', 'r'))).toMatchObject({ kind: 'syntax' });
  });

  test('writes the file of the module with 0600, after the result, and only says so on standard error', async () => {
    const plain = reporting();
    await runImport(command(), plain.deps);
    const name = nextName();
    const made = reporting();
    let outWhenWritten = '';
    made.deps.reportIo = {
      create: async (file) => {
        outWhenWritten = made.out.text;
        const handle = await fs.open(file, 'wx', 0o600);
        return { write: (text) => handle.writeFile(text), close: () => handle.close() };
      },
      remove: (file) => fs.unlink(file),
      schedule: () => () => {},
    };
    expect(await runImport(command({ reportFile: name }), made.deps)).toBe(0);
    expect(made.out.text).toBe(plain.out.text);
    expect(outWhenWritten).toBe(plain.out.text);
    const report = await readReport(name);
    expect(report).toMatchObject({ outcome: 'done', code: 'import.cli.done' });
    expect(report.cli).not.toBe('other');
    expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
    expect((await readFile(path.join(dir, name), 'utf8')).endsWith('}\n')).toBe(true);
    expect(made.err.text).toContain(`Wrote the diagnostic file: ${path.join(dir, name)}\n`);
    expect(made.err.text).toContain('email address, URL or token');
    expect(made.err.text).toContain('how large the source is');
    expect(made.err.text).toContain('only a few pages');
    expect(made.err.text).not.toContain('left out');
    expect(plain.err.text).toBe('');
  });

  test('says it in Japanese', async () => {
    const made = reporting();
    const name = nextName();
    await runImport(command({ reportFile: name, lang: 'ja' }), made.deps);
    expect(made.err.text).toContain(`診断のファイルを書きました: ${path.join(dir, name)}\n`);
    expect(made.err.text).toContain('送る前に開いて確かめられます\n');
  });

  test('gives the module no trial without --report-out', async () => {
    const { deps, api } = reporting();
    await runImport(command(), deps);
    expect(api.execute.mock.calls[0][1]).not.toHaveProperty('trial');
    await runImport(command({ reportFile: nextName() }), deps);
    expect(api.execute.mock.calls[1][1]).toHaveProperty('trial', expect.any(Function));
  });

  test.each([
    ['failed', 'import.bundle.incomplete', 1],
    ['interrupted', 'import.bundle.aborted', 130],
    ['invalid', 'import.cli.invalid_input', 2],
  ] as const)('writes it for an outcome of %s', async (outcome, code, exit) => {
    const name = nextName();
    const { deps } = reporting(prepared({ outcome, code }));
    expect(await runImport(command({ reportFile: name }), deps)).toBe(exit);
    expect(await readReport(name)).toMatchObject({ outcome, code });
  });

  test('gives the outcome of a crash, not the one the module returned', async () => {
    let crash = () => {};
    const made = harness(async (_command, context) => {
      context.trial?.(trialOf());
      crash();
      return prepared();
    });
    made.deps.cwd = dir;
    made.deps.onCrash = (listener) => {
      crash = listener;
      return () => {};
    };
    const name = nextName();
    expect(await runImport(command({ reportFile: name }), made.deps)).toBe(1);
    expect(await readReport(name)).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
  });

  test('writes the minimal form when the module cannot be loaded or the credentials cannot be used', async () => {
    const unloadable = nextName();
    const first = reporting();
    first.deps.loadSource = () => {
      throw new Error('SENTINEL');
    };
    expect(await runImport(command({ reportFile: unloadable }), first.deps)).toBe(1);
    await expectMinimal(unloadable, 'failed', 'import.cli.failed');

    const refused = nextName();
    expect(await runImport(command({ reportFile: refused, credentialsFile: 'open-credentials' }), reporting().deps)).toBe(2);
    await expectMinimal(refused, 'invalid', 'import.cli.invalid_input');
  });

  test('writes the minimal form when Ctrl-C interrupts the wait for the credentials', async () => {
    const name = nextName();
    const made = reporting();
    const running = runImport(command({ reportFile: name, credentialsFile: '-' }), made.deps);
    (made.deps.stdin as PassThrough).write('{');
    made.interrupt();
    expect(await running).toBe(130);
    await expectMinimal(name, 'interrupted', 'import.cli.interrupted');
    expect(await readdir(dir)).not.toContain('out');
  });

  test.each([
    ['import.bundle.incomplete', 'import.bundle.incomplete'],
    ['import.test.secret', 'other'],
  ])('writes the minimal form of a module that registers nothing, with the code %s as %s', async (code, written) => {
    const name = nextName();
    const made = reporting(prepared({ outcome: 'failed', code }), null);
    made.deps.loadSource = () => ({ ...made.api, isKnownImportCode: (value: string) => value === 'import.bundle.incomplete' });
    expect(await runImport(command({ reportFile: name }), made.deps)).toBe(1);
    await expectMinimal(name, 'failed', written);
  });

  const FAILURE = 'Could not write the diagnostic file. The result of the import is not affected.\n';

  /** The exit code and standard output of the same command without the file. */
  const unaffected = async () => {
    const plain = reporting();
    return { exit: await runImport(command(), plain.deps), out: plain.out.text };
  };

  test.each<[string, () => Promise<{ name: string; keeps?: string }>]>([
    [
      'the file exists',
      async () => {
        await writeFile(path.join(dir, 'existing'), 'kept');
        return { name: 'existing', keeps: 'existing' };
      },
    ],
    [
      'it is a symbolic link',
      async () => {
        await writeFile(path.join(dir, 'linked'), 'kept');
        await symlink(path.join(dir, 'linked'), path.join(dir, 'link'));
        return { name: 'link', keeps: 'linked' };
      },
    ],
    ['its parent does not exist', async () => ({ name: 'no/such/parent.json' })],
    [
      'its real place is inside --out, which does not exist yet',
      async () => {
        // `alias/out` and `out` are the same place, and `out` is not there.
        await symlink(dir, path.join(dir, 'alias'));
        return { name: 'alias/out/report.json' };
      },
    ],
    [
      'it is in --out through a symbolic link',
      async () => {
        await mkdir(path.join(dir, 'real-out'));
        await symlink(path.join(dir, 'real-out'), path.join(dir, 'to-out'));
        return { name: 'to-out/report.json' };
      },
    ],
  ])('writes nothing and keeps the result when %s', async (name, arrange) => {
    const target = await arrange();
    const made = reporting();
    const out = name.includes('symbolic') ? 'real-out' : 'out';
    const expected = await unaffected();
    expect(await runImport(command({ reportFile: target.name, dir: out }), made.deps)).toBe(expected.exit);
    expect(made.out.text).toBe(expected.out);
    expect(made.err.text).toBe(FAILURE);
    if (target.keeps) expect(await readFile(path.join(dir, target.keeps), 'utf8')).toBe('kept');
    else await expect(stat(path.join(dir, target.name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('keeps the result when the report cannot be made', async () => {
    const name = nextName();
    const made = reporting(prepared(), () => {
      throw new Error('SENTINEL');
    });
    expect(await runImport(command({ reportFile: name }), made.deps)).toBe(0);
    expect(made.err.text).toBe(FAILURE);
    await expect(stat(path.join(dir, name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('writes it when --out lies under a regular file', async () => {
    await writeFile(path.join(dir, 'notes.txt'), '');
    const name = nextName();
    const made = reporting(prepared({ outcome: 'failed', code: 'import.bundle.incomplete' }));
    expect(await runImport(command({ reportFile: name, dir: 'notes.txt/bundle' }), made.deps)).toBe(1);
    expect(await readReport(name)).toMatchObject({ outcome: 'failed', code: 'import.bundle.incomplete' });
  });

  test('closes and removes a file it created when writing it fails', async () => {
    const name = nextName();
    const made = reporting();
    const calls: string[] = [];
    made.deps.reportIo = {
      create: async (file) => {
        await writeFile(file, '', { flag: 'wx' });
        return {
          write: async () => {
            throw new Error('SENTINEL');
          },
          close: async () => void calls.push('close'),
        };
      },
      remove: (file) => {
        calls.push('remove');
        return fs.unlink(file);
      },
      schedule: () => () => {},
    };
    expect(await runImport(command({ reportFile: name }), made.deps)).toBe(0);
    expect(made.err.text).toBe(FAILURE);
    expect(calls).toEqual(['close', 'remove']);
    await expect(stat(path.join(dir, name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('that never finishes', () => {
    /** Timers that run out only when the test says so. */
    const timers = () => {
      const pending: { ms: number; expired: () => void }[] = [];
      return {
        pending,
        schedule: (ms: number, expired: () => void) => {
          const entry = { ms, expired };
          pending.push(entry);
          return () => {
            const at = pending.indexOf(entry);
            if (at >= 0) pending.splice(at, 1);
          };
        },
      };
    };
    /** Bounded, so that a condition that never comes fails instead of keeping jest alive. */
    const until = async (condition: () => boolean) => {
      for (let turn = 0; turn < 10_000 && !condition(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(condition()).toBe(true);
    };

    test.each([
      ['the write', true],
      ['the creation', false],
    ])('is given up after its time when %s hangs, with the result already printed and the exit code kept', async (_name, created) => {
      const clock = timers();
      const removed: string[] = [];
      const made = reporting(prepared({ outcome: 'failed', code: 'import.bundle.incomplete' }));
      let hanging = false;
      const hang = () => {
        hanging = true;
        return new Promise<never>(() => {});
      };
      const io: ImportReportIo = {
        create: async () => (created ? { write: hang, close: async () => {} } : hang()),
        remove: async (file) => void removed.push(file),
        schedule: clock.schedule,
      };
      made.deps.reportIo = io;
      const running = runImport(command({ reportFile: 'slow.json' }), made.deps);
      await until(() => hanging);
      expect(JSON.parse(made.out.text).code).toBe('import.bundle.incomplete');
      // The shorter limit is the one of the writing.
      const writing = clock.pending.reduce((shortest, timer) => (timer.ms < shortest.ms ? timer : shortest));
      expect(clock.pending.map((timer) => timer.ms).sort()).toEqual([4000, 5000]);
      writing.expired();
      expect(await running).toBe(1);
      expect(removed).toEqual(created ? [path.join(dir, 'slow.json')] : []);
      expect(made.err.text).toBe(FAILURE);
    });

    test('ends at the total limit even when removing and telling hang too', async () => {
      const clock = timers();
      const made = reporting();
      let writing = false;
      let removing = false;
      const hang = () => {
        writing = true;
        return new Promise<never>(() => {});
      };
      made.deps.reportIo = {
        create: async () => ({ write: hang, close: async () => {} }),
        remove: () => {
          removing = true;
          return new Promise<never>(() => {});
        },
        schedule: clock.schedule,
      };
      const running = runImport(command({ reportFile: 'stuck.json' }), made.deps);
      await until(() => writing);
      clock.pending.find((timer) => timer.ms === 4000)?.expired();
      await until(() => removing);
      clock.pending.find((timer) => timer.ms === 5000)?.expired();
      expect(await running).toBe(0);
    });
  });

  test('escapes what could disguise a line, lists at most 50 names and keeps them off standard output', async () => {
    const odd = 'a\nb\u202ec\u2028d\u0007';
    const unlisted = [{ category: 'macro', kind: odd }, ...Array.from({ length: 50 }, (_, i) => ({ category: 'block', kind: `kind-${i}` }))];
    const made = reporting(prepared(), trialOf({ hiddenPlugin: 'plug\u200bin', unlisted }));
    const plain = reporting();
    await runImport(command(), plain.deps);
    await runImport(command({ reportFile: nextName() }), made.deps);
    expect(made.out.text).toBe(plain.out.text);
    expect(made.err.text).toContain('Kinds left out of the file');
    expect(made.err.text).toContain('  macro: a\\u{a}b\\u{202e}c\\u{2028}d\\u{7}\n');
    expect(made.err.text).toContain('  plug\\u{200b}in\n');
    expect(made.err.text).toContain('  block: kind-48\n');
    expect(made.err.text).not.toContain('kind-49');
  });
});
