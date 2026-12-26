/**
 * Attachment tool catalog.
 *
 * MCP tool arguments are JSON text. HTML is text, so `crowi_embed_html` takes it
 * directly and works for an AI service that can reach the wiki only over MCP.
 * The bytes of any other file cannot travel that way: `crowi_begin_attachment_upload` only issues a short-lived upload
 * URL (`POST /pages/{page_id}/attachment-uploads`); the client then PUTs the
 * raw bytes to that URL over plain HTTP, outside MCP, and places the returned
 * Markdown into the page with `crowi_update_page`.
 */
import { BeginAttachmentUploadRequestSchema, EmbedHtmlRequestSchema } from '@crowi/api-contract';
import { z } from 'zod';

import { EMBEDDED_ARTIFACT_MAX_BYTES } from 'src/artifact/constants';

import { okResult } from '../result';
import type { ToolDescriptor } from '../server';
import { ARTIFACT_HTML_RULES_NOTE } from './artifact-note';

/**
 * Every value here is produced by the server (URL, expiry, limit, fixed
 * instructions) — none is user content — so the result is not fenced as
 * untrusted data.
 */
export const mapBeginUploadResult = (body: unknown) => {
  const r = body as { upload_url: string; method: string; headers: Record<string, string>; expires_at: string; max_bytes: number; instructions: string };
  const text = `Upload URL issued (expires ${r.expires_at}, max ${r.max_bytes} bytes). Nothing is saved until you PUT the file.\n${r.instructions}`;
  return okResult(text, {
    upload_url: r.upload_url,
    method: r.method,
    headers: r.headers,
    expires_at: r.expires_at,
    max_bytes: r.max_bytes,
    instructions: r.instructions,
  });
};

const EMBEDDED_SIZE_NOTE = `at most ${EMBEDDED_ARTIFACT_MAX_BYTES / 1024} KiB (or the administrator's artifact size limit when that is smaller)`;

export const mapEmbedHtmlResult = (body: unknown) => {
  const r = body as { attachment: { id: string }; url: string; markdown: string };
  return okResult(
    `The HTML is stored but not shown yet. Write this line into the page body as its own paragraph with crowi_update_page (using the revision_id from crowi_get_page):\n${r.markdown}`,
    { attachment_id: r.attachment.id, url: r.url, markdown: r.markdown },
  );
};

export const attachmentTools: ToolDescriptor[] = [
  {
    name: 'crowi_embed_html',
    description: [
      `Store an HTML component (a chart, a small tool) to show inside a page's Markdown. Pass the HTML itself: a fragment or a complete document, ${EMBEDDED_SIZE_NOTE}. The page body is not changed by this call: write the returned markdown into it as its own paragraph with crowi_update_page, and it is shown there as a sandboxed frame titled by \`title\`. Each call stores a new file, so to change a component store the new HTML and replace the old line in the body. The HTML is checked first; a rule violation is refused with ARTIFACT_WRITE_REJECTED (ruleId, reason, target) and nothing is stored. Requires the attachments:write scope.`,
      `The artifact rules are the same as for an artifact page: ${ARTIFACT_HTML_RULES_NOTE}`,
    ].join(' '),
    method: 'POST',
    path: '/pages/{page_id}/embedded-artifacts',
    schema: {
      page_id: z.string().describe('The id of the page the component is for.'),
      ...EmbedHtmlRequestSchema.shape,
    },
    kind: 'body',
    scope: 'attachments:write',
    resultMapper: mapEmbedHtmlResult,
  },
  {
    name: 'crowi_begin_attachment_upload',
    description: [
      "Start attaching a file to a wiki page. This call only issues a temporary upload URL; nothing is saved until you HTTP PUT the file's raw bytes to the returned upload_url (no Authorization header; send the raw file bytes, not multipart or form data; Content-Length must equal the size_bytes you declared; the URL is valid for 10 minutes and is not single-use, so do not PUT again after it succeeds; if the PUT ends in a connection reset, treat it as rejected and start over with a new upload URL). The PUT response contains markdown: pass it to crowi_update_page (with the revision_id from crowi_get_page) to place the file in the page body. Requires the attachments:write scope.",
      `To embed HTML inside a page's Markdown, crowi_embed_html takes the HTML directly. For an HTML file already on disk, pass artifact: true here instead and PUT the file: a fragment or a complete document, ${EMBEDDED_SIZE_NOTE}. The HTML is checked once on upload; a rule violation makes the PUT answer 422 ARTIFACT_WRITE_REJECTED (ruleId, reason, target). Write the markdown from the response into the page body as its own paragraph and it is shown there as a sandboxed frame, titled by the link text.`,
      `The artifact rules are the same as for an artifact page: ${ARTIFACT_HTML_RULES_NOTE}`,
    ].join(' '),
    method: 'POST',
    path: '/pages/{page_id}/attachment-uploads',
    schema: {
      page_id: z.string().describe('The id of the page to attach the file to.'),
      ...BeginAttachmentUploadRequestSchema.shape,
    },
    kind: 'body',
    scope: 'attachments:write',
    resultMapper: mapBeginUploadResult,
  },
];
