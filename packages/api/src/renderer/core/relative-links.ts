import { decodeRelativeRefPath, isExternalRef } from '@crowi/api-contract';
import type { Root } from 'mdast';
import type { PipelineMetadata } from '../pipeline';

// Counted on the decoded page path, the unit the wikilink grammar limits, so
// percent-encoding does not shorten what an author may write.
const MAX_DECODED_PATH_LENGTH = 256;

/**
 * Collects the path part of every relative `link` destination into
 * `metadata.relativeLinks`, as written. `Backlink` resolves them against the
 * page path, which is only known at save time. Reads the tree without changing it.
 */
export function collectRelativeLinks(tree: Root, metadata: PipelineMetadata): void {
  const found = new Set<string>();
  walk(tree);
  metadata.relativeLinks = Array.from(found);

  function walk(node: { type?: string; url?: unknown; children?: unknown[] }): void {
    if (node.type === 'link' && typeof node.url === 'string') collect(node.url);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child as { type?: string; url?: unknown; children?: unknown[] });
    }
  }

  function collect(url: string): void {
    if (url.startsWith('/') || isExternalRef(url)) return;
    const pathPart = url.split(/[?#]/, 1)[0];
    const decoded = decodeRelativeRefPath(pathPart);
    if (decoded === null || decoded === '' || decoded.length > MAX_DECODED_PATH_LENGTH) return;
    found.add(pathPart);
  }
}
