/**
 * How the change view of a page is put together from `GET /pages/{page_id}/changes`: which blocks are shown, folded
 * or drawn twice, and the one synthetic mdast root that goes through the sanitizer (`change-view-nodes.ts`).
 */
import { CHANGE_VIEW_DEL_NODE_TYPE, CHANGE_VIEW_INS_NODE_TYPE, type ChangeViewBlock } from '@crowi/api-contract';

/** The toggle of the change bar; not the `mode` of the API response. */
export type ChangeDisplayMode = 'changes_only' | 'full';

interface ResponseBlock {
  /** Position of the block in the response. */
  index: number;
  block: ChangeViewBlock;
}
export interface ChangeDisplayBlock {
  type: 'block';
  kind: ChangeViewBlock['kind'];
  /** Position of the first block in the response. */
  index: number;
  /** One block, or a run of added or of removed blocks that is shown as one change. */
  members: ResponseBlock[];
}
/** A run of blocks behind one "show the unchanged part" button; `id` is the index of its first block. */
export type ChangeDisplayItem = ChangeDisplayBlock | { type: 'fold'; id: string; index: number };

export interface ChangeDisplayInput {
  viewMode: ChangeDisplayMode;
  blocks: ChangeViewBlock[];
  expandedFolds: ReadonlySet<string>;
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown>; g?: unknown; crowiDiagram?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

const asNode = (value: unknown): MdNode | null => (typeof value === 'object' && value !== null && 'type' in value ? (value as MdNode) : null);

const isDefinitionType = (type: string) => type === 'definition' || type === 'footnoteDefinition';

/** A definition draws nothing on its own, so it is never an item of the view nor a change. */
function isDefinitionBlock(block: ChangeViewBlock): boolean {
  const node = asNode(block.kind === 'deleted' ? block.previous : block.node);
  return !!node && isDefinitionType(node.type);
}

const joinsRun = (kind: ChangeViewBlock['kind']) => kind === 'added' || kind === 'deleted';

export function buildChangeDisplay({ viewMode, blocks, expandedFolds }: ChangeDisplayInput): { items: ChangeDisplayItem[]; changeCount: number } {
  const shown: ResponseBlock[] = blocks.flatMap((block, index) => (isDefinitionBlock(block) ? [] : [{ index, block }]));
  const continuesRun = ({ block }: ResponseBlock, position: number) => joinsRun(block.kind) && shown[position - 1]?.block.kind === block.kind;
  const changeCount = shown.filter((item, position) => item.block.kind !== 'unchanged' && !continuesRun(item, position)).length;

  const items: ChangeDisplayItem[] = [];
  const push = (member: ResponseBlock) => {
    const { kind } = member.block;
    const last = items.at(-1);
    if (joinsRun(kind) && last?.type === 'block' && last.kind === kind) last.members.push(member);
    else items.push({ type: 'block', kind, index: member.index, members: [member] });
  };
  if (viewMode === 'full') {
    shown.forEach(push);
    return { items, changeCount };
  }

  const isHeading = ({ block }: ResponseBlock) => asNode(block.node)?.type === 'heading';
  const kept = new Set<number>();
  let headingAbove: number | null = null;
  shown.forEach((item, position) => {
    if (item.block.kind === 'unchanged') {
      if (isHeading(item)) headingAbove = position;
      return;
    }
    kept.add(position);
    if (headingAbove !== null && !(item.block.kind === 'added' && isHeading(item))) kept.add(headingAbove);
  });

  let run: ResponseBlock[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const id = String(run[0].index);
    if (expandedFolds.has(id)) run.forEach(push);
    else items.push({ type: 'fold', id, index: run[0].index });
    run = [];
  };
  shown.forEach((item, position) => {
    if (!kept.has(position)) {
      run.push(item);
      return;
    }
    flush();
    push(item);
  });
  flush();
  return { items, changeCount };
}

/**
 * A copy of removed content with nothing that answers to an anchor, and a placeholder where a generated diagram was:
 * decoding its image a second time only to show it as removed is not worth it.
 */
export function reduceOldFragment(value: unknown, blockIndex: number): unknown {
  const node = asNode(value);
  if (!node) return value;
  if (node.type === 'html' && node.data?.g === 1 && node.data.crowiDiagram !== undefined) {
    return { type: 'crowiChangePlaceholder', kind: 'diagram', blockIndex };
  }
  const copy: MdNode = { ...node };
  if (node.data?.hProperties) {
    const hProperties = { ...node.data.hProperties };
    delete hProperties.id;
    delete hProperties.name;
    copy.data = { ...node.data, hProperties };
  }
  if (node.children) copy.children = node.children.map((child) => reduceOldFragment(child, blockIndex) as MdNode);
  return copy;
}

const isBlankText = (node: MdNode) => node.type === 'text' && (node.value ?? '').trim() === '';

/** A node all of whose content was removed, such as a restored list item: its own anchor is old as well. */
function isRemoved(node: MdNode): boolean {
  if (node.type === CHANGE_VIEW_DEL_NODE_TYPE) return true;
  const children = node.children;
  return !!children?.some(isRemoved) && children.every((child) => isBlankText(child) || isRemoved(child));
}

/** `marked` as the changed-parts view draws it: its removed content reduced like any old content. */
function reduceRemoved(node: MdNode, blockIndex: number): unknown {
  if (isRemoved(node)) return reduceOldFragment(node, blockIndex);
  return node.children ? { ...node, children: node.children.map((child) => reduceRemoved(child, blockIndex)) } : node;
}

export const CHANGE_FULL_MARK_NODE_BUDGET = 20_000;
export const CHANGE_FULL_MARK_MAX_DEPTH = 64;

class TooLarge extends Error {}

/** A copy without removed parts, adjacent plain text merged; every node walked is charged to the budget. */
function normalize(node: MdNode, budget: { remaining: number }, depth: number): MdNode {
  budget.remaining -= 1;
  if (budget.remaining < 0 || depth > CHANGE_FULL_MARK_MAX_DEPTH) throw new TooLarge();
  if (!node.children) return node;
  return {
    ...node,
    children: mergeText(node.children.filter((child) => child.type !== CHANGE_VIEW_DEL_NODE_TYPE).map((child) => normalize(child, budget, depth + 1))),
  };
}

function mergeText(nodes: MdNode[]): MdNode[] {
  const merged: MdNode[] = [];
  for (const node of nodes) {
    if (node.type === 'text' && node.value === '') continue;
    const previous = merged.at(-1);
    if (node.type === 'text' && !node.data && previous?.type === 'text' && !previous.data) {
      merged[merged.length - 1] = { ...previous, value: `${previous.value}${node.value}` };
    } else {
      merged.push(node);
    }
  }
  return merged;
}

/** The tree with each `crowiChangeIns` replaced by what it holds. */
function withoutInsertionMarks(node: MdNode): MdNode {
  if (!node.children) return node;
  const unwrap = (child: MdNode): MdNode[] =>
    child.type === CHANGE_VIEW_INS_NODE_TYPE ? (child.children ?? []).flatMap(unwrap) : [withoutInsertionMarks(child)];
  return { ...node, children: mergeText(node.children.flatMap(unwrap)) };
}

function isSameContent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = (value: Record<string, unknown>) => Object.keys(value).filter((key) => key !== 'position' && value[key] !== undefined);
  const leftKeys = keys(left);
  return leftKeys.length === keys(right).length && leftKeys.every((key) => isSameContent(left[key], right[key]));
}

/**
 * Whether an inserted-mark wrapper would change how a paragraph is drawn: a paragraph holding only a link can be an
 * embedded artifact, and one holding only a laid-out image becomes a figure, both only while it is a direct child.
 */
function wrappingChangesLayout(node: MdNode): boolean {
  if (node.type === 'paragraph') {
    const content = (node.children ?? []).filter((child) => !isBlankText(child));
    if (content.length === 1 && content[0].type === CHANGE_VIEW_INS_NODE_TYPE) {
      const inner = (content[0].children ?? []).filter((child) => !isBlankText(child));
      const only = inner.length === 1 ? inner[0] : null;
      if (only?.type === 'link' || only?.type === 'linkReference') return true;
      const layout = only?.data?.hProperties;
      if (only?.type === 'image' && (layout?.['data-crowi-image-align'] || layout?.['data-crowi-image-float'])) return true;
    }
  }
  return !!node.children?.some(wrappingChangesLayout);
}

/**
 * The current content with only its insertions marked, or `null` when `marked` cannot say that faithfully: the caller
 * then draws `node` as it is, so the full view never shows anything but the current text.
 */
export function currentWithInsertions(marked: unknown, node: unknown, budget: { remaining: number }): unknown {
  const markedNode = asNode(marked);
  const currentNode = asNode(node);
  if (!markedNode || !currentNode) return null;
  try {
    const drawn = normalize(markedNode, budget, 0);
    const current = normalize(currentNode, budget, 0);
    if (!isSameContent(withoutInsertionMarks(drawn), current) || wrappingChangesLayout(drawn)) return null;
    return drawn;
  } catch {
    return null;
  }
}

export interface CollectedDefinitions {
  definitions: unknown[];
  footnoteDefinitions: unknown[];
}

/** The reference and footnote definitions of each side, including folded blocks and the inside of containers. */
export function collectDefinitions(blocks: ChangeViewBlock[]): { current: CollectedDefinitions; old: CollectedDefinitions } {
  const current: CollectedDefinitions = { definitions: [], footnoteDefinitions: [] };
  const old: CollectedDefinitions = { definitions: [], footnoteDefinitions: [] };
  const collect = (value: unknown, into: CollectedDefinitions) => {
    const node = asNode(value);
    if (!node) return;
    if (node.type === 'definition') into.definitions.push(node);
    else if (node.type === 'footnoteDefinition') into.footnoteDefinitions.push(node);
    for (const child of node.children ?? []) collect(child, into);
  };
  for (const block of blocks) {
    collect(block.node, current);
    if (block.kind === 'changed' || block.kind === 'deleted') collect(block.previous, old);
  }
  return { current, old };
}

/** The root the change view renders, with every wrapper `changeViewRenderer` knows. */
export function buildChangeTree({ viewMode, blocks, expandedFolds }: ChangeDisplayInput): { type: 'root'; children: unknown[] } {
  const { items } = buildChangeDisplay({ viewMode, blocks, expandedFolds });
  const budget = { remaining: CHANGE_FULL_MARK_NODE_BUDGET };
  const children: unknown[] = [];
  /** Removed content waits here: parsed after the current content, it cannot take an id from it. */
  const olds: unknown[] = [];
  const removed = (previous: unknown, blockIndex: number) => {
    olds.push({ type: 'crowiChangeOld', blockIndex, children: [reduceOldFragment(previous, blockIndex)] });
    return { type: 'crowiChangeSlot', blockIndex };
  };
  const changeContent = (block: ChangeViewBlock, index: number): unknown[] => {
    if (block.kind === 'added') return [block.node];
    if (viewMode === 'full') {
      return block.kind === 'changed' ? [currentWithInsertions(block.marked, block.node, budget) ?? block.node] : [];
    }
    if (block.kind === 'deleted') return [removed(block.previous, index)];
    const marked = asNode(block.marked);
    if (marked) return [reduceRemoved(marked, index)];
    return [
      { type: 'crowiChangePart', side: 'old', blockIndex: index, children: [removed(block.previous, index)] },
      { type: 'crowiChangePart', side: 'new', blockIndex: index, children: [block.node] },
    ];
  };

  for (const item of items) {
    if (item.type === 'fold') children.push({ type: 'crowiChangeFold', blockIndex: item.index });
    else if (item.kind === 'unchanged') children.push(...item.members.map(({ block }) => block.node));
    else {
      const content = item.members.flatMap(({ block, index }) => changeContent(block, index));
      children.push({ type: 'crowiChangeBlock', kind: item.kind, blockIndex: item.index, children: content });
    }
  }
  const { current, old } = collectDefinitions(blocks);
  children.push(
    ...olds,
    ...current.definitions,
    ...old.definitions.map((node) => reduceOldFragment(node, 0)),
    ...current.footnoteDefinitions,
    ...old.footnoteDefinitions.map((node) => reduceOldFragment(node, 0)),
  );
  return { type: 'root', children };
}

/**
 * What the reader of one revision of a page compares it with. `undefined` while `POST /pages/read` has not answered,
 * `null` when there is nothing to compare with.
 */
export interface ChangeContext {
  baseRevisionId: string | null | undefined;
  lastReadRevisionId: string | null;
  readAt: string | null;
}

/** The base of `revisionId`, from the revision that was read before it. */
export function decideChangeContext(previousRevisionId: string | null, revisionId: string): string | null {
  return previousRevisionId === revisionId ? null : previousRevisionId;
}
