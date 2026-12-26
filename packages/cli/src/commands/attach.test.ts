import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { type CliError, setRefreshHook } from '../lib/http';
import { registerAttach } from './attach';

/**
 * `attach add` used to build its multipart part with `new Blob([bytes])` and no
 * `type`, so every upload was declared `application/octet-stream` regardless of
 * what the file actually was. The server stores the declared type verbatim as
 * `fileFormat`, and attachment delivery only serves an allow-listed type inline
 * — so a PNG uploaded through the CLI came back as a download instead of an
 * image. These tests pin the declared type to the file's extension.
 */

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  } as Response;
}

/**
 * A non-JSON response body — what a front reverse proxy (nginx, Caddy, an
 * SSO gateway) answers with, as opposed to crowi's own `{ error: { code,
 * message } }` JSON envelope. `http.ts`'s `parseResponse` falls back to the
 * raw text when `JSON.parse` fails, so `CliError.apiCode` stays `undefined`
 * and `CliError.rawBody` is a string rather than an object — the signal
 * `attach.ts` keys its 413 discrimination off of.
 */
function textResponse(status: number, text: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  } as Response;
}

/** The upload POSTs among `mock`'s calls — asserting this is `[]` proves the upload was never dialed, not just that the total call count matched. */
function uploadPostCalls(mock: jest.Mock<Promise<Response>, [string, RequestInit]>): [string, RequestInit][] {
  return mock.mock.calls.filter(([url, init]) => init.method === 'POST' && url.includes('/attachments'));
}

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
const originalFetch = global.fetch;
let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let stderr: jest.SpyInstance;
let stdout: jest.SpyInstance;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-attach-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'attachments:write' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  }
  global.fetch = originalFetch;
  stderr.mockRestore();
  stdout.mockRestore();
  setRefreshHook(undefined);
});

function build(): Command {
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerAttach(program);
  return program;
}

/**
 * Upload `name` and return the declared type of the multipart `file` part.
 *
 * Re-`upsertProfile`s 'work' (dropping any `uploadPolicy` cached by an
 * earlier call in the same test) so every invocation independently fetches
 * the upload policy — mocked here as a 404 (old server / no policy), which
 * makes `resolveDeclaredMediaType` fall back to the local `media-type.ts`
 * table, same as `mediaTypeForFilename` would, so these declared-type
 * expectations are unaffected by it.
 */
async function declaredTypeFor(name: string): Promise<string> {
  const file = join(tmpRoot, name);
  writeFileSync(file, Buffer.from([0x00, 0x01, 0x02]));
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'attachments:write' } });

  fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
  fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
  fetchMock.mockResolvedValueOnce(jsonResponse(200, { url: '/api/attachments/a1' }));

  await build().parseAsync(['attach', 'add', '/a', file], { from: 'user' });

  const uploadInit = fetchMock.mock.calls[2][1];
  const form = uploadInit.body as FormData;
  const part = form.get('file');
  if (!(part instanceof Blob)) throw new Error('the `file` part is not a Blob');
  return part.type;
}

describe('attach add — declares the file’s media type on the multipart part', () => {
  it('declares image/png for a .png', async () => {
    expect(await declaredTypeFor('shot.png')).toBe('image/png');
  });

  it('declares image/jpeg for both .jpg and .jpeg', async () => {
    expect(await declaredTypeFor('a.jpg')).toBe('image/jpeg');
    fetchMock.mockClear();
    expect(await declaredTypeFor('b.jpeg')).toBe('image/jpeg');
  });

  it('is case-insensitive about the extension', async () => {
    expect(await declaredTypeFor('SHOT.PNG')).toBe('image/png');
  });

  it('declares application/pdf for a .pdf', async () => {
    expect(await declaredTypeFor('doc.pdf')).toBe('application/pdf');
  });

  it('falls back to application/octet-stream for an unknown extension', async () => {
    expect(await declaredTypeFor('thing.qqq')).toBe('application/octet-stream');
  });

  it('falls back to application/octet-stream when there is no extension', async () => {
    expect(await declaredTypeFor('README')).toBe('application/octet-stream');
  });

  it('still sends the filename alongside the declared type', async () => {
    const file = join(tmpRoot, 'named.png');
    writeFileSync(file, Buffer.from([0x00]));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { url: '/api/attachments/a1' }));

    await build().parseAsync(['attach', 'add', '/a', file], { from: 'user' });

    const form = fetchMock.mock.calls[2][1].body as FormData;
    const part = form.get('file') as File;
    expect(part.name).toBe('named.png');
    expect(part.type).toBe('image/png');
  });
});

describe('attach add — server policy pre-flight', () => {
  it('AC-7: prefers the policy extensionHints over the local table when a policy is present', async () => {
    const file = join(tmpRoot, 'report.pdf');
    writeFileSync(file, Buffer.from([0x00]));

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        // The api and CLI extension tables are currently byte-identical, so
        // a real `.pdf` mapping can't prove the policy (not a silent
        // local-table fallback) produced the result. Diverge it here.
        allowedMimeTypes: ['application/x-policy-pdf-test-marker'],
        extensionHints: { pdf: 'application/x-policy-pdf-test-marker' },
        maxBytes: { attachment: 1000, paste: 500, dnd: 2000 },
        profilePicture: { allowedMimeTypes: ['image/png'], maxBytes: 100 },
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { url: '/api/attachments/a1' }));

    await build().parseAsync(['attach', 'add', '/a', file], { from: 'user' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const form = fetchMock.mock.calls[2][1].body as FormData;
    const part = form.get('file') as File;
    expect(part.type).toBe('application/x-policy-pdf-test-marker');
  });

  it('AC-8: rejects a non-allow-listed type locally, before the upload request is ever made', async () => {
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00]));

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        allowedMimeTypes: ['application/pdf'],
        extensionHints: { png: 'image/png' },
        maxBytes: { attachment: 1000, paste: 500, dnd: 2000 },
        profilePicture: { allowedMimeTypes: ['image/png'], maxBytes: 100 },
      }),
    );

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    // Only the page lookup + policy fetch — the upload POST never fired.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(uploadPostCalls(fetchMock)).toHaveLength(0);
  });

  it('AC-8: rejects a file exceeding the policy size limit locally, before the upload request is ever made', async () => {
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00, 0x01, 0x02, 0x03]));

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        allowedMimeTypes: ['image/png'],
        extensionHints: { png: 'image/png' },
        maxBytes: { attachment: 2, paste: 500, dnd: 2000 },
        profilePicture: { allowedMimeTypes: ['image/png'], maxBytes: 100 },
      }),
    );

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(uploadPostCalls(fetchMock)).toHaveLength(0);
  });
});

describe('attach add — front-proxy 413 discrimination', () => {
  /** Skip the local pre-flight (policy fetch 404s → `policy` is null) so the mocked 413 always comes from the upload POST itself. */
  function mockPageAndSkippedPolicy(): void {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
  }

  it("AC-9: a crowi-shaped 413 ({ error: { code, message } }) mentions the SERVER's upload size limit", async () => {
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00]));
    mockPageAndSkippedPolicy();
    fetchMock.mockResolvedValueOnce(jsonResponse(413, { error: { code: 'FILE_TOO_LARGE', message: 'File exceeds the 52428800-byte upload limit' } }));

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    expect(error?.message).toContain("the server's attachment size limit");
    // The proxy-specific wording must NOT appear for a genuine crowi rejection.
    expect(error?.message).not.toContain('reverse proxy');
  });

  it("AC-10: a non-crowi-shaped 413 (e.g. nginx's default HTML error page) blames a front reverse proxy instead, and never echoes the proxy body", async () => {
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00]));
    mockPageAndSkippedPolicy();
    const proxyBody = '<html><head><title>413 Request Entity Too Large</title></head><body><center>nginx/1.25.3</center></body></html>';
    fetchMock.mockResolvedValueOnce(textResponse(413, proxyBody));

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    expect(error?.message).toContain('reverse proxy');
    expect(error?.message).not.toContain("the server's attachment size limit");
    // The proxy's raw HTML body must never be echoed verbatim to the user
    // (only generic crowi-authored guidance text, which may itself mention
    // nginx by name as an example — the check below is for the fabricated
    // proxy body's own distinguishing content, not the word "nginx").
    expect(error?.message).not.toContain(proxyBody);
    expect(error?.message).not.toContain('<html>');
    expect(error?.message).not.toContain('nginx/1.25.3');
  });

  it('AC-10: a 413 whose JSON body LOOKS like the crowi envelope but carries an unknown code still blames a front reverse proxy, not the server', async () => {
    // `parseCrowiError` (`lib/http.ts`) only validates the generic `{
    // error: { code, message } }` SHAPE — it has to, since it is shared by
    // every CLI command's error handling, not just this route's. A gateway
    // or proxy that happens to emit JSON in that same shape (e.g. `{ error:
    // { code: 'proxy_too_large', message: '...' } }`) would set
    // `CliError.apiCode` just like a genuine crowi rejection does. The
    // discrimination has to check the EXACT code the addAttachment route's
    // 413 emits (`FILE_TOO_LARGE`), not merely that some code is present.
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00]));
    mockPageAndSkippedPolicy();
    fetchMock.mockResolvedValueOnce(jsonResponse(413, { error: { code: 'proxy_too_large', message: 'evil message from the proxy' } }));

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    expect(error?.message).toContain('reverse proxy');
    expect(error?.message).not.toContain("the server's attachment size limit");
    expect(error?.message).not.toContain('evil message from the proxy');
  });

  it('AC-10: a 413 with the crowi code but a PARTIAL envelope (missing `message`) still blames a front reverse proxy, not the server', async () => {
    // `parseCrowiError` accepts a partial envelope (a `code` alone is
    // enough to set `CliError.apiCode`, since it is shared by every CLI
    // command and some callers legitimately have no message). A body that
    // is missing `message` therefore fails full `AttachmentErrorSchema`
    // validation even though `apiCode` alone would look like a match — the
    // discrimination must use the full-schema check, not `apiCode` alone.
    const file = join(tmpRoot, 'shot.png');
    writeFileSync(file, Buffer.from([0x00]));
    mockPageAndSkippedPolicy();
    fetchMock.mockResolvedValueOnce(jsonResponse(413, { error: { code: 'FILE_TOO_LARGE' } }));

    const error = await build()
      .parseAsync(['attach', 'add', '/a', file], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );

    expect(error).toBeDefined();
    expect(error?.exitCode).toBe(6);
    expect(error?.message).toContain('reverse proxy');
    expect(error?.message).not.toContain("the server's attachment size limit");
  });
});

const ATTACHMENT_ID = '0123456789abcdef01234567';

/**
 * A byte-carrying `Response` shaped like the strict download route's: a web
 * `ReadableStream` body plus real `Headers` (the command reads
 * `content-type` / `content-disposition` / `content-length` off them).
 */
function binaryResponse(
  bytes: Buffer,
  overrides: { status?: number; contentType?: string | null; disposition?: string | null; contentLength?: string } = {},
): Response {
  const status = overrides.status ?? 200;
  const headers = new Headers();
  const contentType = overrides.contentType === undefined ? 'application/octet-stream' : overrides.contentType;
  const disposition = overrides.disposition === undefined ? "attachment; filename*=UTF-8''note.txt" : overrides.disposition;
  if (contentType !== null) headers.set('content-type', contentType);
  if (disposition !== null) headers.set('content-disposition', disposition);
  if (overrides.contentLength !== undefined) headers.set('content-length', overrides.contentLength);

  return {
    ok: status >= 200 && status < 300,
    status,
    type: 'default',
    headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    }),
    text: async () => bytes.toString('utf8'),
  } as unknown as Response;
}

/**
 * Run `attach download` and return the rejection, asserting there was one.
 * Globals (`--json`) go before the subcommand — commander resolves them via
 * `optsWithGlobals`, and they are only declared on the program.
 */
async function downloadFailure(args: string[], globals: string[] = []): Promise<CliError> {
  const error = await build()
    .parseAsync([...globals, 'attach', 'download', ...args], { from: 'user' })
    .then(
      () => undefined,
      (err: unknown) => err as CliError,
    );
  if (!error) throw new Error('expected the download to fail');
  return error;
}

/**
 * `attach download` writes bytes, so every guard here is about refusing to
 * write the WRONG bytes. The strict route it calls never substitutes the
 * `file-not-found.png` placeholder the browser-facing delivery routes serve,
 * and these tests pin the client half of that contract: a response that is
 * not the route's own answer must not reach the caller's disk.
 */
describe('attach download', () => {
  it('writes the attachment to the -o path and reports it on stderr', async () => {
    const bytes = Buffer.from('hello attachment', 'utf8');
    fetchMock.mockResolvedValueOnce(binaryResponse(bytes, { contentLength: String(bytes.length) }));
    const out = join(tmpRoot, 'note.txt');

    await build().parseAsync(['attach', 'download', ATTACHMENT_ID, '-o', out], { from: 'user' });

    expect(readFileSync(out)).toEqual(bytes);
    // stdout stays empty in human mode — the file is the output.
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain('note.txt');
  });

  it('requests the strict download route with the bearer token, following no redirect', async () => {
    fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.from('x')));

    await build().parseAsync(['attach', 'download', ATTACHMENT_ID, '-o', join(tmpRoot, 'x.bin')], { from: 'user' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://wiki.example.com/api/attachments/${ATTACHMENT_ID}/download`);
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer pat-1');
  });

  it('rejects an id that is not an attachment id without making a request', async () => {
    const error = await downloadFailure(['/some/page', '-o', join(tmpRoot, 'x.bin')]);

    expect(error.exitCode).toBe(6);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a 200 that is not the route’s own answer, and writes no file', async () => {
    // What a captive portal or an SSO gateway returns: a 200 carrying HTML.
    fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.from('<html>sign in</html>'), { contentType: 'text/html; charset=utf-8', disposition: null }));
    const out = join(tmpRoot, 'x.bin');

    const error = await downloadFailure([ATTACHMENT_ID, '-o', out]);

    expect(error.message).toContain('text/html');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses an octet-stream served inline (no attachment disposition)', async () => {
    fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.from('x'), { disposition: 'inline' }));
    const out = join(tmpRoot, 'x.bin');

    await downloadFailure([ATTACHMENT_ID, '-o', out]);

    expect(existsSync(out)).toBe(false);
  });

  it('surfaces a redirect instead of chasing it', async () => {
    const redirect = binaryResponse(Buffer.alloc(0), { status: 302, contentType: null, disposition: null });
    redirect.headers.set('location', 'https://sso.example.com/login');
    fetchMock.mockResolvedValueOnce(redirect);

    const error = await downloadFailure([ATTACHMENT_ID, '-o', join(tmpRoot, 'x.bin')]);

    expect(error.message).toContain('redirected');
    expect(error.message).toContain('https://sso.example.com/login');
  });

  it('maps the route’s FILE_MISSING 404 to a not-found exit code', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(404, { error: { code: 'FILE_MISSING', message: 'The attachment record exists but its stored file is gone' } }),
    );
    const out = join(tmpRoot, 'x.bin');

    const error = await downloadFailure([ATTACHMENT_ID, '-o', out]);

    expect(error.exitCode).toBe(4);
    expect(error.apiCode).toBe('FILE_MISSING');
    expect(existsSync(out)).toBe(false);
  });

  it('deletes the partial file when the body is shorter than Content-Length', async () => {
    // A connection cut mid-transfer. Keeping the partial file would leave
    // something that looks downloaded to everything downstream.
    fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.from('half'), { contentLength: '999' }));
    const out = join(tmpRoot, 'x.bin');

    const error = await downloadFailure([ATTACHMENT_ID, '-o', out]);

    expect(error.message).toContain('truncated');
    expect(existsSync(out)).toBe(false);
  });

  it('rejects --json without -o, since the bytes already own stdout', async () => {
    const error = await downloadFailure([ATTACHMENT_ID], ['--json']);

    expect(error.exitCode).toBe(6);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits a JSON summary alongside the file under --json', async () => {
    const bytes = Buffer.from('hello attachment', 'utf8');
    fetchMock.mockResolvedValueOnce(binaryResponse(bytes));
    const out = join(tmpRoot, 'note.txt');

    await build().parseAsync(['--json', 'attach', 'download', ATTACHMENT_ID, '-o', out], { from: 'user' });

    const printed = JSON.parse(stdout.mock.calls.map(([line]) => String(line)).join(''));
    expect(printed).toEqual({ id: ATTACHMENT_ID, path: out, bytes: bytes.length, filename: 'note.txt' });
  });
});

describe('attach add --artifact', () => {
  const pageResponse = () => jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } });
  const MARKDOWN = '[widget.html](/api/attachments/65f0c0ffee0000000000abcd#crowi-artifact)';
  const written = () => stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
  const run = (...args: string[]) =>
    build()
      .parseAsync(['attach', 'add', '/a', ...args], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as CliError,
      );
  const htmlFile = (name = 'widget.html') => {
    const file = join(tmpRoot, name);
    writeFileSync(file, '<p>widget</p>');
    return file;
  };

  it('sends artifact=true and prints the Markdown that embeds the upload', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { url: '/api/attachments/65f0c0ffee0000000000abcd', markdown: MARKDOWN }));

    expect(await run(htmlFile(), '--artifact')).toBeUndefined();

    expect((fetchMock.mock.calls[2][1].body as FormData).get('artifact')).toBe('true');
    expect(written()).toContain(MARKDOWN);
  });

  it('exits 6 on a rejected artifact, naming the rule, reason and target', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(422, {
        error: {
          code: 'ARTIFACT_WRITE_REJECTED',
          ruleId: 'AI-R13',
          reason: 'SCRIPT_TYPE_FORBIDDEN',
          message: 'This script type is not allowed in an artifact page.',
          target: 'script[type]',
        },
      }),
    );

    const error = await run(htmlFile(), '--artifact');

    expect(error?.exitCode).toBe(6);
    expect(error?.message).toContain('AI-R13');
    expect(error?.message).toContain('SCRIPT_TYPE_FORBIDDEN');
    expect(error?.message).toContain('script[type]');
  });

  it('rejects a file that is not HTML without uploading it', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));

    const error = await run(htmlFile('notes.txt'), '--artifact');

    expect(error?.exitCode).toBe(6);
    expect(uploadPostCalls(fetchMock)).toHaveLength(0);
  });

  it('without the flag sends no artifact field and prints the URL', async () => {
    fetchMock.mockResolvedValueOnce(pageResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse(404, undefined));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { url: '/api/attachments/65f0c0ffee0000000000abcd' }));

    expect(await run(htmlFile())).toBeUndefined();

    expect((fetchMock.mock.calls[2][1].body as FormData).has('artifact')).toBe(false);
    expect(written()).toContain('/api/attachments/65f0c0ffee0000000000abcd');
    expect(written()).not.toContain('crowi-artifact');
  });
});
