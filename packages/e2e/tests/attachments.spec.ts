import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createPageViaApi, getPageBody, updatePageViaApi, uploadAttachmentViaApi } from '../src/api';
import { expect, test } from '../src/fixtures';
import { EditorPage } from '../src/pages/editor-page';

/**
 * feature-image-derivative-optimization Phase 2 — the canonical
 * `/api/attachments/:id` URL embedded in a page body now serves
 * display-priority bytes (falling back to original when no derivative is
 * available), while the attachment detail modal always resolves the
 * explicit `/api/attachments/:id/original` escape hatch for its preview
 * and download action (spec §1/§4/§9). This is the first e2e coverage of
 * the attachment delivery flow at all (no prior spec touched it) and Phase
 * 2 rewrites the most load-bearing part of it — this spec covers, end to
 * end through a real browser:
 *   1. an image embedded in a page body renders via the canonical URL.
 *   2. opening the attachment detail modal (by clicking the embedded
 *      image) shows a download action whose `href` points at the explicit
 *      `/original` URL, not the canonical (display-priority) one.
 *
 * The upload itself goes through the real API (`uploadAttachmentViaApi`,
 * mirroring `createPageViaApi`'s native-`fetch` approach) rather than
 * driving a file-input dialog — the footer/editor upload UI flow itself is
 * not what changed in this phase, so exercising it through the browser
 * would add flake surface without adding coverage of the behaviour under
 * test. A plain 1x1 PNG is enough: whether the canonical URL ends up
 * serving `resized` or `passthrough` bytes is already covered exhaustively
 * at the API/unit level (`image-display-derivative.test.ts`,
 * `attachment.test.ts`) — this spec only needs to prove the DOM actually
 * uses the canonical/`/original` URLs it is supposed to.
 */

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');

/** English + Japanese "Download" (`page.attachment_detail_download`) — kept as a literal-key regex, matching the i18n-tolerant pattern used elsewhere (pagination.spec.ts). */
const DOWNLOAD_PATTERN = /^(Download|ダウンロード)$/;

test('an embedded image renders via the canonical URL, and the attachment detail modal download action points at /original', async ({ userAPage }) => {
  test.setTimeout(60_000);

  const token = `e2eattach${Date.now()}`;
  const pagePath = `/e2e/attachments/${token}`;
  const pageId = await createPageViaApi(userAPage.context(), {
    path: pagePath,
    body: `# Attachment display derivative\n\nSeeded by attachments.spec (${token}).\n`,
  });

  const { url } = await uploadAttachmentViaApi(userAPage.context(), {
    pageId,
    fileName: 'e2e-pixel.png',
    contentType: 'image/png',
    data: PNG_1X1,
  });

  // Embed the canonical URL directly in the body, exactly like the editor's
  // paste/insert flow would — the page-content renderer recognises it via
  // `extractAttachmentId`/`ATTACHMENT_URL_RE` regardless of how it got there.
  await updatePageViaApi(userAPage.context(), {
    pageId,
    body: `# Attachment display derivative\n\n![e2e attachment ${token}](${url})\n`,
  });

  // Scoped by alt text (not just `img[src="${url}"]`): the page footer's
  // attachment-list thumbnail (`AttachmentThumbnail`) ALSO renders an
  // `<img>` at the same canonical `src` (it deliberately stays on `url`,
  // spec §4), so a bare src selector matches 2 elements in strict mode.
  const img = userAPage.getByRole('img', { name: `e2e attachment ${token}` });

  await test.step('the embedded image renders via the canonical (display-priority) URL', async () => {
    await userAPage.goto(pagePath);
    await expect(img).toBeVisible();
    await expect(img).toHaveAttribute('src', url);
    // A successfully decoded, non-zero natural width proves the browser
    // actually received real image bytes back from the canonical URL (not
    // a broken/placeholder response) — the byte-level resized/passthrough
    // distinction itself is covered at the API/unit level, not here.
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  });

  await test.step('clicking the embedded image opens the attachment detail modal, whose download action href points at /original (not the canonical url)', async () => {
    await img.click();
    const downloadLink = userAPage.getByRole('link', { name: DOWNLOAD_PATTERN });
    await expect(downloadLink).toBeVisible();
    await expect(downloadLink).toHaveAttribute('href', `${url}/original`);
  });
});

/**
 * feature-attachment-http-cache — through the web origin's `/api` rewrite (the
 * same path the browser uses), a raw attachment response must stay
 * revalidatable and byte-addressable, and must not be re-encoded on the way.
 */
test('attachment delivery through the web origin supports 304, HEAD and Range, and is never re-encoded', async ({ userAPage }) => {
  test.setTimeout(60_000);

  const token = `e2ecache${Date.now()}`;
  const pageId = await createPageViaApi(userAPage.context(), { path: `/e2e/attachments/${token}`, body: `# cache ${token}\n` });
  const png = await uploadAttachmentViaApi(userAPage.context(), { pageId, fileName: 'cache.png', contentType: 'image/png', data: PNG_1X1 });
  // Highly compressible and over 2 KiB, so any gzip layer would change the bytes.
  const text = Buffer.from('compressible text line\n'.repeat(200));
  const txt = await uploadAttachmentViaApi(userAPage.context(), { pageId, fileName: 'cache.txt', contentType: 'text/plain', data: text });
  const api = userAPage.request;

  await test.step('PNG: 200 with a validator, 304 on revalidation, HEAD and a 2 byte range', async () => {
    const full = await api.get(png.url);
    expect(full.status()).toBe(200);
    const etag = full.headers().etag;
    expect(etag).toBeTruthy();
    expect(full.headers()['cache-control']).toBe('private, no-cache, no-transform');
    expect((await full.body()).equals(PNG_1X1)).toBe(true);

    const revalidated = await api.get(png.url, { headers: { 'If-None-Match': etag } });
    expect(revalidated.status()).toBe(304);
    expect((await revalidated.body()).length).toBe(0);

    const head = await api.head(png.url);
    expect(head.status()).toBe(200);
    expect(head.headers()['content-length']).toBe(String(PNG_1X1.length));

    const ranged = await api.get(png.url, { headers: { Range: 'bytes=0-1' } });
    expect(ranged.status()).toBe(206);
    expect(ranged.headers()['content-range']).toBe(`bytes 0-1/${PNG_1X1.length}`);
    expect((await ranged.body()).equals(PNG_1X1.subarray(0, 2))).toBe(true);
  });

  await test.step('text/plain: gzip is requested but the bytes and ETag are the stored representation', async () => {
    const first = await api.get(`${txt.url}/original`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(first.status()).toBe(200);
    expect(first.headers()['content-encoding']).toBeUndefined();
    expect(first.headers()['content-length']).toBe(String(text.length));
    expect((await first.body()).equals(text)).toBe(true);
    const again = await api.get(`${txt.url}/original`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(again.headers().etag).toBe(first.headers().etag);
  });
});

/** A short mono 8-bit PCM WAV the browser can always decode. */
const buildWav = (seconds: number): Buffer => {
  const sampleRate = 8000;
  const samples = Buffer.alloc(sampleRate * seconds, 128);
  for (let i = 0; i < samples.length; i += 1) samples[i] = 128 + Math.round(40 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
};

test('the attachment detail view plays and seeks WebM video and plays WAV audio, keeping the original download', async ({ userAPage }) => {
  test.setTimeout(90_000);

  const token = `e2emedia${Date.now()}`;
  const pageId = await createPageViaApi(userAPage.context(), { path: `/e2e/attachments/${token}`, body: `# media ${token}\n` });
  const webm = readFileSync(path.join(__dirname, 'fixtures', 'attachment-seek.webm'));
  const video = await uploadAttachmentViaApi(userAPage.context(), { pageId, fileName: 'seek.webm', contentType: 'video/webm', data: webm });
  const audio = await uploadAttachmentViaApi(userAPage.context(), { pageId, fileName: 'tone.wav', contentType: 'audio/wav', data: buildWav(2) });

  await userAPage.goto(`/_attachments?pageId=${encodeURIComponent(pageId)}`);

  await test.step('video: loads metadata, seeks to the middle and plays from there', async () => {
    await userAPage.getByRole('button', { name: 'seek.webm' }).click();
    const player = userAPage.locator('video');
    await expect(player).toHaveAttribute('src', `${video.url}/original`);
    await expect(userAPage.getByRole('link', { name: DOWNLOAD_PATTERN })).toHaveAttribute('href', `${video.url}/original`);
    await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await player.evaluate(
      (el: HTMLVideoElement) =>
        new Promise<void>((resolve) => {
          el.addEventListener('seeked', () => resolve(), { once: true });
          el.currentTime = 5;
        }),
    );
    expect(await player.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(4);
    await player.evaluate((el: HTMLVideoElement) => {
      el.muted = true;
      return el.play();
    });
    await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 15_000 }).toBeGreaterThan(5.1);
    await userAPage.keyboard.press('Escape');
    await expect(player).toHaveCount(0);
  });

  await test.step('audio: plays through the native audio element', async () => {
    await userAPage.getByRole('button', { name: 'tone.wav' }).click();
    const player = userAPage.locator('audio');
    await expect(player).toHaveAttribute('src', `${audio.url}/original`);
    await player.evaluate((el: HTMLAudioElement) => {
      el.muted = true;
      return el.play();
    });
    await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
  });
});

/**
 * feature-attachment-upload-policy — regression coverage for the reported
 * symptom itself: the SAME file type uploaded fine via the "Attach file"
 * button (`POST /pages/:pageId/attachments`, which had no MIME check at
 * all) while being rejected by the editor's drag-and-drop path (`POST
 * /attachments/upload`, whose old `DND_ALLOWED_MIME` did not include office
 * documents). Both affordances now check the same unified
 * `UPLOAD_ALLOWED_MIME` allow-list, so both a `.docx` and the originally
 * reported `text/html` file must succeed identically from either
 * real-browser affordance — this is the first e2e coverage to
 * actually drive the attach-button file input and a synthetic editor drop,
 * rather than uploading via the API directly (see the top-of-file note on
 * why the OTHER test above uses the API instead: that one is not testing
 * this parity).
 */
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * The two types exercised through both affordances: `.docx` (rejected by
 * the old D&D-only allow-list, the everyday-business-file case) and
 * `text/html` (the file type of the originally reported symptom). The
 * bytes are stubs, not byte-valid documents — the upload policy only
 * inspects the declared Content-Type / filename, never the contents, so a
 * small buffer exercises the same code path.
 */
const PARITY_CASES = [
  { label: '.docx', ext: 'docx', mime: DOCX_MIME, bytes: Buffer.from('PK stub docx contents for the attachment-upload-policy e2e regression test') },
  { label: 'text/html', ext: 'html', mime: 'text/html', bytes: Buffer.from('<!doctype html><title>stub</title>') },
] as const;

test('.docx and text/html upload identically via the attach button and via editor drag-and-drop (button-ok/dnd-rejected symptom no longer reproduces)', async ({
  userAPage,
}) => {
  test.setTimeout(90_000);

  const token = `e2eattachpolicy${Date.now()}`;
  const pagePath = `/e2e/attachment-upload-policy/${token}`;
  const pageId = await createPageViaApi(userAPage.context(), {
    path: pagePath,
    body: `# Attachment upload policy parity\n\nSeeded by attachments.spec (${token}).\n`,
  });

  const editor = new EditorPage(userAPage);
  await editor.openSharedPage(pageId);
  const content = userAPage.locator('.cm-content').first();

  for (const { label, ext, mime, bytes } of PARITY_CASES) {
    await test.step(`attach button: the file input accepts the ${label} file and inserts a markdown link`, async () => {
      const buttonFileName = `button-${token}.${ext}`;
      await userAPage.locator('input[type="file"]').setInputFiles({
        name: buttonFileName,
        mimeType: mime,
        buffer: bytes,
      });
      await expect(content).toContainText(`[${buttonFileName}]`, { timeout: 15_000 });
    });

    await test.step(`drag-and-drop: the SAME ${label} file type uploads via the editor drop target too — previously rejected here (the reported symptom)`, async () => {
      const dropFileName = `dnd-${token}.${ext}`;
      await content.click();
      await userAPage.keyboard.press('End');

      const dataTransfer = await userAPage.evaluateHandle(
        ({ base64, name, type }) => {
          const binary = atob(base64);
          const buffer = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) buffer[i] = binary.charCodeAt(i);
          const file = new File([buffer], name, { type });
          const dt = new DataTransfer();
          dt.items.add(file);
          return dt;
        },
        { base64: bytes.toString('base64'), name: dropFileName, type: mime },
      );

      await content.dispatchEvent('drop', { dataTransfer });
      await expect(content).toContainText(`[${dropFileName}]`, { timeout: 15_000 });
    });
  }
});

test('a WAV dropped into the editor is inserted as @[audio] and plays on the saved page', async ({ userAPage }) => {
  test.setTimeout(90_000);

  const token = `e2eembed${Date.now()}`;
  const pagePath = `/e2e/attachments/${token}`;
  const pageId = await createPageViaApi(userAPage.context(), { path: pagePath, body: `# embed ${token}\n` });

  const editor = new EditorPage(userAPage);
  await editor.openSharedPage(pageId);
  const content = userAPage.locator('.cm-content').first();
  await content.click();
  await userAPage.keyboard.press('ControlOrMeta+End');

  const dataTransfer = await userAPage.evaluateHandle((base64) => {
    const binary = atob(base64);
    const buffer = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) buffer[i] = binary.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([buffer], 'tone.wav', { type: 'audio/wav' }));
    return dt;
  }, buildWav(2).toString('base64'));
  await content.dispatchEvent('drop', { dataTransfer });
  await expect(content).toContainText(/@\[audio\]\(\/api\/attachments\/[0-9a-f]{24}\)/, { timeout: 15_000 });

  await editor.clickSave();
  await expect.poll(() => getPageBody(userAPage.context(), pageId), { timeout: 15_000 }).toContain('@[audio](');
  await userAPage.goto(pagePath);

  const player = userAPage.locator('audio');
  await expect(player).toHaveAttribute('src', /\/api\/attachments\/[0-9a-f]{24}\/original$/);
  await player.evaluate((el: HTMLAudioElement) => {
    el.muted = true;
    return el.play();
  });
  await expect.poll(() => player.evaluate((el: HTMLAudioElement) => el.currentTime), { timeout: 15_000 }).toBeGreaterThan(0);
});
