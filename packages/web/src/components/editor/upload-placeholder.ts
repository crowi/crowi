import type { EditorView } from '@codemirror/view';
import {
  attachmentMediaKind,
  buildAttachmentMediaMarkdown,
  canonicalUploadMime,
  UploadAttachmentErrorCodeSchema,
  UploadAttachmentErrorSchema,
} from '@crowi/api-contract';
import { acquireRefreshedToken, apiBaseUrl } from '@/lib/api-client';
import { getAccessToken } from '@/lib/auth-token';
import { allowEditorToken } from '@/lib/editor-reauth-account';
import { notify } from '@/lib/notify';
import { isImageFile } from './upload-policy';

/**
 * RFC-0004 Phase 6/7 — progress-placeholder lifecycle shared by the
 * paste handler (Phase 6) and the drag-and-drop handler (Phase 7).
 *
 * When a file upload starts, the editor splices a GitHub-style
 * `![Uploading name (0%)…](#u=<id>)` placeholder into the document at
 * the cursor. As the upload streams, the percentage is updated in
 * place; on success the placeholder token is replaced with the final
 * `![name](url)`. On failure the placeholder is removed entirely (the
 * failure is surfaced via a toast instead) so a transient error never
 * leaves broken `![](#…)` image markdown behind.
 *
 * Every mutation is a normal CodeMirror transaction. In a collaborative
 * editor `yCollab` intercepts those transactions and turns them into
 * Yjs deltas, so the placeholder + progress updates also propagate to
 * other connected collaborators (RFC §"Progress percentage rendering").
 *
 * **Replacement is keyed by upload id, not filename** (RFC §"Multiple
 * uploads in flight"): the id is embedded in the placeholder's link
 * target (`](#u=<id>)`). Two concurrent uploads of `screenshot.png`
 * therefore get two distinct, individually-addressable placeholders and
 * cannot be confused when they finish out of order.
 *
 * The pure helpers (`buildPlaceholderText`, `buildSuccessText`,
 * `findPlaceholderRange`, `ownLinePadding`) are exported so the
 * placeholder grammar is unit-testable without mounting an editor.
 */

/** Result of a completed upload, as returned by `/attachments/upload`. */
export interface UploadOutcome {
  url: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/** Marker prefix for the upload-id fragment embedded in a placeholder link. */
const ID_FRAGMENT_PREFIX = '#u=';

/** Counter feeding `newUploadId` — unique within the tab's lifetime. */
let uploadIdSeq = 0;

/** Mint a fresh, collision-free upload id for one in-flight upload. */
export function newUploadId(): string {
  uploadIdSeq += 1;
  return `${Date.now().toString(36)}-${uploadIdSeq.toString(36)}`;
}

/**
 * Auto-generate the paste filename per RFC §"Image paste" — the
 * `pasted-{timestamp}.{ext}` shape. `ext` is derived from the blob's
 * MIME type (falls back to `png`).
 */
export function generatePastedFilename(mimeType: string): string {
  const ext = MIME_TO_EXT[mimeType] ?? 'png';
  return `pasted-${Date.now()}.${ext}`;
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

/**
 * Strip Markdown bracket characters from a filename before it is spliced
 * into a placeholder / reference token.
 *
 * `findPlaceholderRange` locates a placeholder by walking back from the
 * `](#u=<id>)` tail to the nearest `[`, assuming the placeholder text
 * itself contains no brackets. A user-supplied drag-and-drop filename
 * can legitimately contain `[` / `]` (`paste`'s auto-generated names
 * never do), which would break that scan and the resulting
 * `[name](url)` link syntax. `[` / `]` are replaced with `(` / `)` so
 * the displayed name stays readable while the bracket grammar is safe.
 */
export function sanitizeFilename(filename: string): string {
  return filename.replace(/\[/g, '(').replace(/\]/g, ')');
}

/**
 * The in-progress placeholder text, e.g.
 * `![Uploading pasted-1.png (37%)…](#u=abc-1)`. Non-image files use the
 * `[…]` (link) form rather than `![…]` (image) so the rendered Markdown
 * matches the eventual reference shape.
 */
export function buildPlaceholderText(uploadId: string, filename: string, percent: number, isImage: boolean): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const bang = isImage ? '!' : '';
  return `${bang}[Uploading ${filename} (${clamped}%)…](${ID_FRAGMENT_PREFIX}${uploadId})`;
}

/** Final success token: `![name](url)` for images, `[name](url)` otherwise. */
export function buildSuccessText(filename: string, url: string, isImage: boolean): string {
  const bang = isImage ? '!' : '';
  return `${bang}[${filename}](${url})`;
}

/**
 * Locate the placeholder for `uploadId` in `doc`. The placeholder is the
 * whole `[…](#u=<id>)` (optionally `!`-prefixed) token; we find the
 * `](#u=<id>)` tail then walk back to the matching `[` (or `![`).
 * Returns `null` when the placeholder is no longer present (e.g. a
 * collaborator deleted it mid-upload).
 */
export function findPlaceholderRange(doc: string, uploadId: string): { from: number; to: number } | null {
  const tail = `](${ID_FRAGMENT_PREFIX}${uploadId})`;
  const tailIdx = doc.indexOf(tail);
  if (tailIdx < 0) return null;
  // Walk back to the opening `[` that has no nested `[` / `]` between it
  // and the tail (the placeholder text never contains brackets itself).
  const openBracket = doc.lastIndexOf('[', tailIdx);
  if (openBracket < 0) return null;
  const from = openBracket > 0 && doc[openBracket - 1] === '!' ? openBracket - 1 : openBracket;
  return { from, to: tailIdx + tail.length };
}

/**
 * Newline padding so an image token lands on its own line when spliced
 * at `pos`. A bare `![](url)` dropped at the end of a `## Heading` or a
 * list item would otherwise glue onto that line (`## Heading![](url)`),
 * which is broken Markdown — GitHub's editor breaks the line the same
 * way. `leading` is a `\n` unless `pos` already starts a line; `trailing`
 * a `\n` unless it ends one. Returned separately (rather than pre-joined)
 * so a caller removing the placeholder again knows how much padding it
 * inserted.
 */
export function ownLinePadding(doc: string, pos: number): { leading: string; trailing: string } {
  return {
    leading: pos > 0 && doc[pos - 1] !== '\n' ? '\n' : '',
    trailing: pos < doc.length && doc[pos] !== '\n' ? '\n' : '',
  };
}

/**
 * Insert `text` at `pos` and return the absolute offset just after it.
 * The follow-up replacements re-locate the placeholder by id, so the
 * caller does not need to track positions across collaborator edits.
 */
export function insertPlaceholder(view: EditorView, pos: number, text: string): void {
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: pos + text.length },
  });
}

/**
 * Replace the placeholder for `uploadId` with `text`. No-op when the
 * placeholder has vanished. Used both for the in-place percentage
 * updates and the final success / failure swap.
 */
export function replacePlaceholder(view: EditorView, uploadId: string, text: string): void {
  const range = findPlaceholderRange(view.state.doc.toString(), uploadId);
  if (!range) return;
  view.dispatch({ changes: { from: range.from, to: range.to, insert: text } });
}

/**
 * Remove the placeholder for `uploadId` from the document, together with
 * up to `leadingPad` / `trailingPad` own-line-padding newlines that were
 * inserted around it (see `ownLinePadding`). Used when an upload fails:
 * a removed placeholder restores the document so the user can retry from
 * clean, rather than leaving a broken `![](#…)` image behind. The
 * padding newlines are only consumed when still present (a collaborator
 * may have edited around them). No-op when the placeholder has vanished.
 */
export function removePlaceholder(view: EditorView, uploadId: string, leadingPad = 0, trailingPad = 0): void {
  const doc = view.state.doc.toString();
  const range = findPlaceholderRange(doc, uploadId);
  if (!range) return;
  let { from } = range;
  let { to } = range;
  if (leadingPad > 0 && from > 0 && doc[from - 1] === '\n') from -= 1;
  if (trailingPad > 0 && doc[to] === '\n') to += 1;
  view.dispatch({ changes: { from, to } });
}

/** Percentage step below which a progress update is throttled away. */
const PROGRESS_STEP = 5;
/** Minimum interval between progress updates regardless of step. */
const PROGRESS_INTERVAL_MS = 500;

/**
 * Build a throttled progress callback for one upload. Updates the
 * placeholder percentage only when the percent advanced ≥ 5 points OR
 * ≥ 500 ms elapsed since the last write (RFC §"Progress percentage
 * rendering") — this caps the Yjs traffic a long upload generates.
 * `100%` always flushes so the bar visibly completes.
 */
export function makeProgressUpdater(view: EditorView, uploadId: string, filename: string, isImage: boolean): (percent: number) => void {
  let lastPercent = 0;
  // Seed `lastAt` with the construction time — the placeholder is
  // already showing `0%`, so the first 500 ms window starts now and a
  // tiny early progress tick (< 5%) is throttled rather than flushed.
  let lastAt = Date.now();
  return (percent: number) => {
    const now = Date.now();
    const advancedEnough = percent - lastPercent >= PROGRESS_STEP;
    const waitedEnough = now - lastAt >= PROGRESS_INTERVAL_MS;
    if (percent < 100 && !advancedEnough && !waitedEnough) return;
    lastPercent = percent;
    lastAt = now;
    replacePlaceholder(view, uploadId, buildPlaceholderText(uploadId, filename, percent, isImage));
  };
}

/**
 * POST a file to `/api/attachments/upload` with browser-side upload
 * progress. Neither ts-rest nor `apiClient`'s `$post` surfaces upload
 * progress, so this uses `XMLHttpRequest` directly — `xhr.upload.
 * onprogress` is the only cross-browser way to observe a multipart
 * upload streaming out. The endpoint, field names, and error envelope
 * all match the `apiClient.attachments.upload.$post` contract
 * (RFC-0006 Phase 4 Batch 6 — `uploadAttachmentRoute`).
 *
 * Resolves with the `UploadOutcome` on 200; rejects with an `Error`
 * whose `.message` is the server-supplied (or generic) message on any
 * non-200, so the caller can surface it in a toast.
 *
 * feature-auth-cookie-fallback-scope — `POST /attachments/upload` is not a
 * headerless delivery route (`createAttachmentAuth` only accepts the
 * `crowi.accessToken` cookie for GET/HEAD by-id / original / by-key), so a
 * token-missing upload must not fire the XHR headerless: it recovers a
 * token through the same single-flight refresh `apiFetch` uses first, and
 * only sends once a Bearer credential is available.
 *
 * Deliberately NOT an `async function`: when a token is already available
 * (the common case), `sendUpload` below is called and returned directly,
 * so the `XMLHttpRequest` is still opened synchronously within this same
 * call — exactly the pre-existing timing `runUpload`'s callers depend on.
 * Wrapping the whole body in `async` would add an extra microtask tick even
 * on that hot path (an `async function` returning a `Promise` implicitly
 * chains through one more `.then()`), which is only actually necessary on
 * the token-recovery branch.
 */
export function uploadAttachment(file: File, filename: string, pageId: string, onProgress: (percent: number) => void): Promise<UploadOutcome> {
  const existingToken = getAccessToken();
  if (existingToken) {
    if (!allowEditorToken(existingToken)) return Promise.reject(new Error('Authentication is required.'));
    return sendUpload(existingToken, file, filename, pageId, onProgress, { renewOnUnauthorized: true });
  }
  return acquireRefreshedToken().then((accessToken) => {
    if (!accessToken || !allowEditorToken(accessToken)) {
      throw new Error('Authentication is required.');
    }
    return sendUpload(accessToken, file, filename, pageId, onProgress);
  });
}

/**
 * Whether `body` is genuinely the 413 crowi's own upload-size rejection
 * emits: a valid `UploadAttachmentErrorSchema` envelope AND specifically
 * `error === 'too_large'` — the only code `POST /attachments/upload` ever
 * pairs with a 413 (its other error codes all use different HTTP statuses).
 * Checking the schema alone is not enough: a reverse proxy's own JSON error
 * body (e.g. `{ error: 'rate_limited', message: '...' }`) can coincidentally
 * validate against the schema's code enum while never having come from
 * crowi's size check, and echoing its message would leak that untrusted
 * text. Used below to tell a genuine crowi rejection apart from a front
 * reverse proxy's.
 */
function isUploadTooLargeEnvelope(body: unknown): body is { error: 'too_large'; message: string } {
  const parsed = UploadAttachmentErrorSchema.safeParse(body);
  return parsed.success && parsed.data.error === UploadAttachmentErrorCodeSchema.enum.too_large;
}

/**
 * Shown instead of the server message when a 413's body doesn't match
 * {@link isUploadTooLargeEnvelope}. Deliberately does not repeat crowi's own
 * upload limit: the rejection happened before the request reached crowi,
 * so that number is not the relevant one (see the CLI's mirror of this
 * in `attach.ts`).
 */
const FRONT_REVERSE_PROXY_REJECTION_MESSAGE =
  'A reverse proxy in front of the server rejected this upload, not crowi itself — likely its own (smaller) body-size limit. Check the proxy configuration.';

/**
 * `renewOnUnauthorized`: on a 401, renew the token and send once more. The token can expire unnoticed while only the
 * collab socket is in use.
 */
function sendUpload(
  accessToken: string,
  file: File,
  filename: string,
  pageId: string,
  onProgress: (percent: number) => void,
  { renewOnUnauthorized = false } = {},
): Promise<UploadOutcome> {
  return new Promise<UploadOutcome>((resolve, reject) => {
    const url = `${apiBaseUrl()}/attachments/upload`;

    const form = new FormData();
    form.append('file', file, filename);
    form.append('pageId', pageId);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress((event.loaded / event.total) * 100);
    };

    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON body — fall through to the generic message */
      }
      if (xhr.status === 200 && body && typeof body === 'object') {
        resolve(body as UploadOutcome);
        return;
      }
      // A 413 whose body isn't crowi's own upload-error envelope did not
      // come from crowi: a front reverse proxy rejected the request first
      // (e.g. nginx's default 1 MB `client_max_body_size`). Its body can
      // be arbitrary HTML/text, so it is never surfaced — only the
      // crowi-authored message above is.
      if (xhr.status === 413 && !isUploadTooLargeEnvelope(body)) {
        reject(new Error(FRONT_REVERSE_PROXY_REJECTION_MESSAGE));
        return;
      }
      const message =
        body && typeof body === 'object' && 'message' in body && typeof (body as { message: unknown }).message === 'string'
          ? (body as { message: string }).message
          : 'Upload failed.';
      if (xhr.status === 401 && renewOnUnauthorized) {
        acquireRefreshedToken().then((renewedToken) => {
          if (renewedToken && allowEditorToken(renewedToken)) resolve(sendUpload(renewedToken, file, filename, pageId, onProgress));
          else reject(new Error(message));
        }, reject);
        return;
      }
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error('Upload failed: network error.'));
    xhr.onabort = () => reject(new Error('Upload aborted.'));

    xhr.send(form);
  });
}

/**
 * Drive one file upload end-to-end against an `EditorView`: insert the
 * placeholder at `pos`, stream progress into it, and swap in the final
 * success / failure token. Shared verbatim by paste (Phase 6) and
 * drag-and-drop (Phase 7).
 *
 * The `filename` is sanitised before it ever enters the document
 * ({@link sanitizeFilename}): a drag-and-drop file can carry `[` / `]`
 * in its name, which would corrupt the placeholder bracket grammar
 * `findPlaceholderRange` relies on. The original `File` is still sent to
 * the server verbatim — only the displayed token text is sanitised.
 */
export async function runUpload(view: EditorView, file: File, filename: string, pos: number, pageId: string): Promise<void> {
  const isImage = isImageFile(file);
  const uploadId = newUploadId();
  const displayName = sanitizeFilename(filename);

  // Images and playable media are placed on their own line (see `ownLinePadding`);
  // inline file links (`[name](url)`) are fine mid-sentence and get no padding.
  // The line is decided before sending, so only the browser's declared type is known here.
  const placeholder = buildPlaceholderText(uploadId, displayName, 0, isImage);
  const ownLine = isImage || attachmentMediaKind(canonicalUploadMime(file.type)) !== null;
  const { leading, trailing } = ownLine ? ownLinePadding(view.state.doc.toString(), pos) : { leading: '', trailing: '' };
  insertPlaceholder(view, pos, `${leading}${placeholder}${trailing}`);
  const onProgress = makeProgressUpdater(view, uploadId, displayName, isImage);

  try {
    const outcome = await uploadAttachment(file, filename, pageId, onProgress);
    const mediaKind = attachmentMediaKind(outcome.mimeType);
    replacePlaceholder(view, uploadId, mediaKind ? buildAttachmentMediaMarkdown(mediaKind, outcome.url) : buildSuccessText(displayName, outcome.url, isImage));
  } catch (err) {
    // Remove the placeholder (and its own-line padding) and toast the
    // server-supplied reason. A failed upload — a transient storage
    // error, a permission change — leaves no broken `![](#…)` image
    // markdown behind; the user retries from a clean document.
    const reason = err instanceof Error && err.message ? err.message : 'Upload failed.';
    notify.error(`${displayName}: ${reason}`);
    removePlaceholder(view, uploadId, leading.length, trailing.length);
  }
}
