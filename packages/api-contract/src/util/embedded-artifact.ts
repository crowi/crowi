/**
 * The body notation of an embedded artifact: an ordinary link to the page's attachment carrying a fixed fragment.
 * Consumers that do not know it keep reading it as a link, and the URL stays the `/api/attachments/<id>` form the
 * attachment `inUse` scan recognises.
 */
export const EMBEDDED_ARTIFACT_LINK_FRAGMENT = 'crowi-artifact';

const EMBEDDED_ARTIFACT_HREF_PATTERN = new RegExp(`^/api/attachments/([0-9a-f]{24})#${EMBEDDED_ARTIFACT_LINK_FRAGMENT}$`);

export function buildEmbeddedArtifactHref(attachmentId: string): string {
  return `/api/attachments/${attachmentId}#${EMBEDDED_ARTIFACT_LINK_FRAGMENT}`;
}

export function parseEmbeddedArtifactHref(href: string | undefined): { attachmentId: string } | null {
  const match = href === undefined ? null : EMBEDDED_ARTIFACT_HREF_PATTERN.exec(href);
  return match ? { attachmentId: match[1] } : null;
}
