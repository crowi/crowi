import type { TocEntryResponse } from '@crowi/api-contract';
import type { Heading, Nodes, Root } from 'mdast';

import type { PipelineResult } from './pipeline';

export interface HeadingLocation {
  depth: number;
  /** The `id` the headings transform stamped on the node (`data.hProperties.id`); null when absent. */
  anchorId: string | null;
  startOffset: number;
}

export interface LocatedHeadings {
  /** The exact string that was parsed; every `startOffset` indexes into it. */
  source: string;
  /** Every heading node that still carries a source position, in document order. */
  headings: HeadingLocation[];
  toc: TocEntryResponse[];
}

export interface HeadingSection {
  anchorId: string;
  level: number;
  text: string;
  body: string;
}

const hasChildren = (node: Nodes): node is Nodes & { children: Nodes[] } => 'children' in node && Array.isArray(node.children);

const anchorOf = (heading: Heading): string | null => {
  const id = (heading.data as { hProperties?: { id?: unknown } } | undefined)?.hProperties?.id;
  return typeof id === 'string' ? id : null;
};

export function collectHeadings(source: string, result: PipelineResult): LocatedHeadings {
  const headings: HeadingLocation[] = [];
  const walk = (node: Nodes) => {
    if (node.type === 'heading') {
      const startOffset = node.position?.start.offset;
      if (typeof startOffset === 'number') {
        headings.push({ depth: node.depth, anchorId: anchorOf(node), startOffset });
      }
    }
    if (hasChildren(node)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(result.tree as Root);
  return { source, headings, toc: result.metadata.toc };
}

/** Offset just after the last line break (`\n`, `\r` or `\r\n`) before `offset`, or 0. */
function lineStart(source: string, offset: number): number {
  for (let i = offset - 1; i >= 0; i--) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) return i + 1;
  }
  return 0;
}

/**
 * The markdown of the section a toc anchorId names: from the heading's line up to the line of the next heading at
 * the same or a shallower depth (deeper sub-headings are included), or the end of the source.
 */
export function sliceSection(located: LocatedHeadings, anchor: string): HeadingSection | null {
  const entry = located.toc.find((item) => item.anchorId === anchor);
  if (!entry) return null;
  const index = located.headings.findIndex((heading) => heading.anchorId === anchor);
  if (index < 0) return null;
  const selected = located.headings[index];

  const start = lineStart(located.source, selected.startOffset);
  const next = located.headings.slice(index + 1).find((heading) => heading.depth <= selected.depth);
  const end = next ? lineStart(located.source, next.startOffset) : located.source.length;

  return {
    anchorId: entry.anchorId,
    level: entry.level,
    text: entry.text,
    body: located.source.slice(start, end).replace(/[\r\n]+$/, ''),
  };
}
