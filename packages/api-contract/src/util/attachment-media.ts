/**
 * Audio and video attachments written as `@[audio](url)` / `@[video](url)` in a page body. Consumers that do not know
 * the notation keep reading it as `@` followed by a link.
 */
export type AttachmentMediaKind = 'audio' | 'video';

/** The formats native players can show; mirrors the types delivered inline by the attachment route. */
const MEDIA_KIND_BY_FORMAT: Record<string, AttachmentMediaKind> = {
  'video/mp4': 'video',
  'video/webm': 'video',
  'audio/mpeg': 'audio',
  'audio/wav': 'audio',
};

export function attachmentMediaKind(fileFormat: string): AttachmentMediaKind | null {
  return MEDIA_KIND_BY_FORMAT[fileFormat.split(';')[0].trim().toLowerCase()] ?? null;
}

export function buildAttachmentMediaMarkdown(kind: AttachmentMediaKind, url: string): string {
  return `@[${kind}](${url})`;
}

const ATTACHMENT_MEDIA_HREF_PATTERN = /^\/api\/attachments\/([0-9a-f]{24})(?:\/original)?$/;

export function parseAttachmentMediaHref(href: string | undefined): { attachmentId: string } | null {
  const match = href === undefined ? null : ATTACHMENT_MEDIA_HREF_PATTERN.exec(href);
  return match ? { attachmentId: match[1] } : null;
}
