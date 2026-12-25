/**
 * A visit that arrived through a share link is not a read. The redirector marks the page it claimed, and the first view
 * of that page takes the mark, whether or not it could have recorded a read.
 */
const landed = new Set<string>();

export function markLinkShareLanding(pageId: string): void {
  landed.add(pageId);
}

export function takeLinkShareLanding(pageId: string): boolean {
  return landed.delete(pageId);
}
