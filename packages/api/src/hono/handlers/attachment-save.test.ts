import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { allocateUploadTmpPath, buildAttachmentMarkdown, streamBodyToTmp } from './attachment-save';

const streamOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

const exists = async (p: string): Promise<boolean> =>
  fs
    .access(p)
    .then(() => true)
    .catch(() => false);

describe('streamBodyToTmp', () => {
  let dir: string;
  let tmpPath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crowi-stream-body-'));
    tmpPath = allocateUploadTmpPath(dir);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes the whole body and reports its byte count when it matches the declared length', async () => {
    const bytes = Buffer.from('hello, attachment');
    const result = await streamBodyToTmp(streamOf(bytes.subarray(0, 5), bytes.subarray(5)), tmpPath, { maxBytes: 100, declaredBytes: bytes.length });

    expect(result).toEqual({ ok: true, bytes: bytes.length });
    expect(await fs.readFile(tmpPath)).toEqual(bytes);
  });

  it('stops with too_large as soon as the body passes maxBytes, and removes the tmp file', async () => {
    const result = await streamBodyToTmp(streamOf(Buffer.alloc(8), Buffer.alloc(8)), tmpPath, { maxBytes: 10, declaredBytes: 10 });

    expect(result).toEqual({ ok: false, reason: 'too_large' });
    expect(await exists(tmpPath)).toBe(false);
  });

  it('reports size_mismatch for a body shorter than declared, and removes the tmp file', async () => {
    const result = await streamBodyToTmp(streamOf(Buffer.alloc(5)), tmpPath, { maxBytes: 10, declaredBytes: 10 });

    expect(result).toEqual({ ok: false, reason: 'size_mismatch' });
    expect(await exists(tmpPath)).toBe(false);
  });

  it('reports size_mismatch for a body longer than declared but within maxBytes, and removes the tmp file', async () => {
    const result = await streamBodyToTmp(streamOf(Buffer.alloc(12)), tmpPath, { maxBytes: 20, declaredBytes: 10 });

    expect(result).toEqual({ ok: false, reason: 'size_mismatch' });
    expect(await exists(tmpPath)).toBe(false);
  });

  it('reports aborted when the body stream errors part-way (client disconnect), and removes the tmp file', async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.alloc(4));
      },
      pull(controller) {
        controller.error(new Error('client went away'));
      },
    });

    const result = await streamBodyToTmp(failing, tmpPath, { maxBytes: 100, declaredBytes: 50 });

    expect(result).toEqual({ ok: false, reason: 'aborted' });
    expect(await exists(tmpPath)).toBe(false);
  });

  it('reports size_mismatch for a missing body without creating a tmp file', async () => {
    const result = await streamBodyToTmp(null, tmpPath, { maxBytes: 100, declaredBytes: 10 });

    expect(result).toEqual({ ok: false, reason: 'size_mismatch' });
    expect(await exists(tmpPath)).toBe(false);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('buildAttachmentMarkdown', () => {
  const url = '/api/attachments/507f1f77bcf86cd799439011';

  it('embeds an image', () => {
    expect(buildAttachmentMarkdown({ originalName: 'photo.png', url, fileFormat: 'image/png' })).toBe(`![photo.png](${url})`);
  });

  it('links a non-image file', () => {
    expect(buildAttachmentMarkdown({ originalName: 'report.pdf', url, fileFormat: 'application/pdf' })).toBe(`[report.pdf](${url})`);
  });

  it.each([
    ['audio/mpeg', 'audio'],
    ['audio/wav', 'audio'],
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
  ])('embeds %s as @[%s]', (fileFormat, kind) => {
    expect(buildAttachmentMarkdown({ originalName: 'clip', url, fileFormat })).toBe(`@[${kind}](${url})`);
  });

  it.each(['video/quicktime', 'audio/ogg'])('keeps %s as a link', (fileFormat) => {
    expect(buildAttachmentMarkdown({ originalName: 'clip', url, fileFormat })).toBe(`[clip](${url})`);
  });

  it.each([
    ['\\', 'a\\b.txt', 'a\\\\b.txt'],
    ['[', 'a[b.txt', 'a\\[b.txt'],
    [']', 'a]b.txt', 'a\\]b.txt'],
    ['<', 'a<b.txt', 'a\\<b.txt'],
    ['>', 'a>b.txt', 'a\\>b.txt'],
    ['`', 'a`b.txt', 'a\\`b.txt'],
    ['*', 'a*b.txt', 'a\\*b.txt'],
  ])('backslash-escapes %s in the label', (_char, name, escaped) => {
    expect(buildAttachmentMarkdown({ originalName: name, url, fileFormat: 'text/plain' })).toBe(`[${escaped}](${url})`);
  });

  it('keeps a Japanese filename as is', () => {
    expect(buildAttachmentMarkdown({ originalName: '会議の写真.jpg', url, fileFormat: 'image/jpeg' })).toBe(`![会議の写真.jpg](${url})`);
  });
});
