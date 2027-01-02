import { parseAttachmentMediaHref } from '@crowi/api-contract';
import type { Element, ElementContent, Root, RootContent } from 'hast';

/** The element an `@[audio](url)` / `@[video](url)` pair becomes; its component must never let it reach the DOM. */
export const ATTACHMENT_MEDIA_ELEMENT = 'crowi-attachment-media';

function mediaElement(previous: RootContent | undefined, node: RootContent): Element | null {
  if (previous?.type !== 'text' || !previous.value.endsWith('@')) return null;
  // `dataCrowiMdLink` is stamped on links Markdown made; its value is empty, so only the key says so.
  if (node.type !== 'element' || node.tagName !== 'a' || !('dataCrowiMdLink' in node.properties)) return null;
  const [label, ...rest] = node.children;
  if (rest.length > 0 || label?.type !== 'text' || (label.value !== 'audio' && label.value !== 'video')) return null;
  const href = node.properties.href;
  if (typeof href !== 'string') return null;
  const parsed = parseAttachmentMediaHref(href);
  if (!parsed) return null;
  return { type: 'element', tagName: ATTACHMENT_MEDIA_ELEMENT, properties: { mediaKind: label.value, attachmentId: parsed.attachmentId, href }, children: [] };
}

/** Replaces each media embed in the sanitized tree with an element of its own, dropping the `@` that introduced it. */
export function markAttachmentMediaTags(tree: Root): void {
  const stack: Array<Root | Element> = [tree];
  for (let parent = stack.pop(); parent; parent = stack.pop()) {
    const children: RootContent[] = [];
    for (const node of parent.children) {
      const previous = children.at(-1);
      const media = mediaElement(previous, node);
      if (media && previous?.type === 'text') {
        const value = previous.value.slice(0, -1);
        if (value === '') children.pop();
        else children[children.length - 1] = { ...previous, value };
        children.push(media);
        continue;
      }
      if (node.type === 'element') stack.push(node);
      children.push(node);
    }
    parent.children = children as ElementContent[];
  }
}
