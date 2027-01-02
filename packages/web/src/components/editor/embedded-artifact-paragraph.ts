import { parseEmbeddedArtifactHref } from '@crowi/api-contract';
import type { Element, ElementContent, Root } from 'hast';
import { cloneElement, createElement, type ElementType, Fragment, isValidElement, type Key, type ReactElement, type ReactNode } from 'react';

/** The element a paragraph holding only an embedded artifact link becomes; its component must never let it reach the DOM. */
export const EMBEDDED_ARTIFACT_PARAGRAPH = 'crowi-artifact-paragraph';

/** The attachment a paragraph embeds: its only content, whitespace aside, is one link carrying the artifact fragment. */
function embeddedAttachmentId(paragraph: Element): string | null {
  let link: ElementContent | null = null;
  for (const child of paragraph.children) {
    if (child.type === 'comment' || (child.type === 'text' && child.value.trim() === '')) continue;
    if (link !== null) return null;
    link = child;
  }
  if (link?.type !== 'element' || link.tagName !== 'a' || typeof link.properties.href !== 'string') return null;
  return parseEmbeddedArtifactHref(link.properties.href)?.attachmentId ?? null;
}

/** Gives embedded artifact paragraphs a name of their own in the sanitized tree, and the attachment they show. */
export function markEmbeddedArtifactParagraphs(tree: Root): void {
  const stack: Array<Root | Element> = [tree];
  for (let parent = stack.pop(); parent; parent = stack.pop()) {
    for (const node of parent.children) {
      if (node.type !== 'element') continue;
      const attachmentId = node.tagName === 'p' ? embeddedAttachmentId(node) : null;
      if (attachmentId === null) {
        stack.push(node);
        continue;
      }
      node.tagName = EMBEDDED_ARTIFACT_PARAGRAPH;
      node.properties = { ...node.properties, attachmentId };
    }
  }
}

/** `jsx` of `react/jsx-runtime`, as far as wrapping it needs. */
type CreateElement = (type: ElementType, props: unknown, key?: Key) => ReactElement;

/**
 * Wraps `jsx` / `jsxs` so that an embedded artifact neither remounts nor moves when content around it is added or
 * removed: either one reloads its iframe and loses what the reader entered there. The renderer's own keys count
 * elements of a name from the start of their parent, so a paragraph added above an artifact takes over the element of
 * one below it, and React then moves the artifact. Here an artifact, and whatever holds one, is keyed by the
 * attachment, and its siblings are counted from the artifact before them.
 */
export function createArtifactKeeper(component: unknown): (create: CreateElement) => CreateElement {
  /** The attachment an element of this tree shows, or the first one inside it. */
  const attachmentOf = new WeakMap<object, string>();

  const rekey = (nodes: ReactNode[]): ReactNode[] => {
    let after = '';
    const counts = new Map<string, number>();
    const nextKey = (name: string): string => {
      const count = counts.get(name) ?? 0;
      counts.set(name, count + 1);
      return `${name}-${count}`;
    };
    return nodes.map((node) => {
      // Text has no key of its own and would be matched by its position.
      if (!isValidElement(node)) return createElement(Fragment, { key: nextKey(`${after}text`) }, node);
      const attachment = attachmentOf.get(node);
      if (attachment === undefined) return cloneElement(node, { key: nextKey(`${after}${String(node.key).replace(/-\d+$/, '')}`) });
      const key = nextKey(`artifact:${attachment}`);
      after = `${key}/`;
      return cloneElement(node, { key });
    });
  };

  return (create) => (type, props, key) => {
    const { children } = props as { children?: ReactNode };
    const nodes: ReactNode[] = Array.isArray(children) ? children : [children];
    const held = nodes.find((node) => isValidElement(node) && attachmentOf.has(node));
    const element = create(type, held === undefined ? props : { ...(props as object), children: rekey(nodes) }, key);
    const attachment = type === component ? (props as { attachmentId: string }).attachmentId : attachmentOf.get(held as object);
    if (attachment !== undefined) attachmentOf.set(element, attachment);
    return element;
  };
}
