/**
 * The synthetic mdast nodes of the feed reader's change view and how they survive the sanitizer. A Crowi-owned node
 * becomes an element carrying a marker id (`toHast` handlers), the sanitizer restores that id because `toHast` made
 * the element, and `markChangeNodes` turns it into a component name afterwards.
 *
 * The ids carry a nonce drawn for each render, so an author cannot write one that matches.
 */
import { CHANGE_VIEW_DEL_NODE_TYPE, CHANGE_VIEW_INS_NODE_TYPE } from '@crowi/api-contract';
import type { Element, ElementContent, Root, RootContent } from 'hast';

export const CHANGE_MARKER_PREFIX = '_crowi_ch_';

export type ChangeBlockKind = 'added' | 'changed' | 'deleted';
export type ChangeSide = 'old' | 'new';
export type ChangePlaceholderKind = 'diagram';

/** `blockIndex` is the position of the block in the change response; `old` and `slot` pair up by it. */
export interface ChangeBlockNode {
  type: 'crowiChangeBlock';
  kind: ChangeBlockKind;
  blockIndex: number;
  children: unknown[];
}
export interface ChangePartNode {
  type: 'crowiChangePart';
  side: ChangeSide;
  blockIndex: number;
  children: unknown[];
}
export interface ChangeFoldNode {
  type: 'crowiChangeFold';
  blockIndex: number;
}
export interface ChangePlaceholderNode {
  type: 'crowiChangePlaceholder';
  kind: ChangePlaceholderKind;
  blockIndex: number;
}
/** Removed content, parsed at the end of the document so that it cannot win an id over the current content. */
export interface ChangeOldNode {
  type: 'crowiChangeOld';
  blockIndex: number;
  children: unknown[];
}
/** Where the content of the `crowiChangeOld` with the same `blockIndex` goes back to. */
export interface ChangeSlotNode {
  type: 'crowiChangeSlot';
  blockIndex: number;
}

export type ChangeMarker =
  | { type: 'block'; kind: ChangeBlockKind; blockIndex: number; serial: number }
  | { type: 'part'; side: ChangeSide; blockIndex: number; serial: number }
  | { type: 'fold'; blockIndex: number; serial: number }
  | { type: 'ph'; kind: ChangePlaceholderKind; blockIndex: number; serial: number }
  | { type: 'mark'; mark: 'ins' | 'del'; serial: number }
  | { type: 'end'; serial: number }
  | { type: 'old'; blockIndex: number; serial: number }
  | { type: 'slot'; blockIndex: number; serial: number };

export function changeMarkerId(nonce: string, marker: ChangeMarker): string {
  const head = `${CHANGE_MARKER_PREFIX}${nonce}_${marker.type}`;
  switch (marker.type) {
    case 'block':
    case 'ph':
      return `${head}_${marker.kind}_${marker.blockIndex}_${marker.serial}`;
    case 'part':
      return `${head}_${marker.side}_${marker.blockIndex}_${marker.serial}`;
    case 'mark':
      return `${head}_${marker.mark}_${marker.serial}`;
    case 'end':
      return `${head}_${marker.serial}`;
    case 'fold':
    case 'old':
    case 'slot':
      return `${head}_${marker.blockIndex}_${marker.serial}`;
  }
}

const NUMBER = '(0|[1-9]\\d{0,8})';
const MARKER_SHAPES: ReadonlyArray<[RegExp, (m: RegExpExecArray) => ChangeMarker]> = [
  [
    new RegExp(`^block_(added|changed|deleted)_${NUMBER}_${NUMBER}$`),
    (m) => ({ type: 'block', kind: m[1] as ChangeBlockKind, blockIndex: Number(m[2]), serial: Number(m[3]) }),
  ],
  [new RegExp(`^part_(old|new)_${NUMBER}_${NUMBER}$`), (m) => ({ type: 'part', side: m[1] as ChangeSide, blockIndex: Number(m[2]), serial: Number(m[3]) })],
  [new RegExp(`^fold_${NUMBER}_${NUMBER}$`), (m) => ({ type: 'fold', blockIndex: Number(m[1]), serial: Number(m[2]) })],
  [new RegExp(`^ph_(diagram)_${NUMBER}_${NUMBER}$`), (m) => ({ type: 'ph', kind: 'diagram', blockIndex: Number(m[2]), serial: Number(m[3]) })],
  [new RegExp(`^mark_(ins|del)_${NUMBER}$`), (m) => ({ type: 'mark', mark: m[1] as 'ins' | 'del', serial: Number(m[2]) })],
  [new RegExp(`^end_${NUMBER}$`), (m) => ({ type: 'end', serial: Number(m[1]) })],
  [new RegExp(`^old_${NUMBER}_${NUMBER}$`), (m) => ({ type: 'old', blockIndex: Number(m[1]), serial: Number(m[2]) })],
  [new RegExp(`^slot_${NUMBER}_${NUMBER}$`), (m) => ({ type: 'slot', blockIndex: Number(m[1]), serial: Number(m[2]) })],
];

/** The marker an id names, only for the render's nonce and only in one of the shapes `changeMarkerId` writes. */
export function parseChangeMarker(id: unknown, nonce: string): ChangeMarker | null {
  const head = `${CHANGE_MARKER_PREFIX}${nonce}_`;
  if (typeof id !== 'string' || !id.startsWith(head)) return null;
  const rest = id.slice(head.length);
  for (const [shape, read] of MARKER_SHAPES) {
    const match = shape.exec(rest);
    if (match) return read(match);
  }
  return null;
}

/** Markers that hold content and therefore carry an end marker. */
function needsEnd(marker: ChangeMarker): boolean {
  return marker.type === 'block' || marker.type === 'part' || marker.type === 'old' || marker.type === 'mark';
}

interface Found {
  element: Element;
  parent: Root | Element;
}

/**
 * Whether the parser left the wrapper's content as it was put in: the end marker is inside the wrapper, and nothing
 * but whitespace follows it there. Author HTML that closes the wrapper early moves the end marker out; HTML that
 * swallows what comes after puts content behind it.
 */
function holdsItsContent(wrapper: Element, end: Element): boolean {
  let seenEnd = false;
  const stack: ElementContent[] = [...wrapper.children].reverse();
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node === end) {
      seenEnd = true;
      stack.push(...[...end.children].reverse());
      continue;
    }
    if (seenEnd && (node.type === 'element' || (node.type === 'text' && node.value.trim() !== ''))) return false;
    if (node.type === 'element') stack.push(...[...node.children].reverse());
  }
  return seenEnd;
}

function detach({ element, parent }: Found): void {
  const at = parent.children.indexOf(element);
  if (at >= 0) parent.children.splice(at, 1);
}

/** Content that was removed from the page must not answer to any anchor. */
function stripAnchors(root: Element): void {
  const stack: Element[] = [root];
  for (let element = stack.pop(); element; element = stack.pop()) {
    delete element.properties.id;
    delete element.properties.name;
    delete element.properties.dataSectionId;
    for (const child of element.children) if (child.type === 'element') stack.push(child);
  }
}

const COMPONENT_NAMES = {
  block: 'crowi-change-block',
  part: 'crowi-change-part',
  fold: 'crowi-change-fold',
  ph: 'crowi-change-placeholder',
} as const;

/**
 * Checks that every marker issued for this render is intact in the sanitized tree and, only then, rewrites the tree:
 * wrappers become `crowi-change-*` elements, the removed content goes back to its place, and no marker id is left.
 * Returns false, leaving the tree alone, when author HTML broke a wrapper or a mark: showing it could present removed
 * text as current, or the reverse.
 */
export function markChangeNodes(tree: Root, nonce: string, issued: ReadonlyMap<number, ChangeMarker>): boolean {
  const markers = new Map<number, Found[]>();
  const ends = new Map<number, Found[]>();

  const stack: Array<Root | Element> = [tree];
  for (let parent = stack.pop(); parent; parent = stack.pop()) {
    for (const element of parent.children as RootContent[]) {
      if (element.type !== 'element') continue;
      stack.push(element);
      const marker = parseChangeMarker(element.properties.id, nonce);
      const expected = marker && issued.get(marker.serial);
      if (!marker || !expected) continue;
      let into: Map<number, Found[]>;
      if (marker.type === 'end' && needsEnd(expected)) into = ends;
      else if (element.properties.id === changeMarkerId(nonce, expected)) into = markers;
      else continue;
      const list = into.get(marker.serial);
      if (list) list.push({ element, parent });
      else into.set(marker.serial, [{ element, parent }]);
    }
  }

  const slots = new Map<number, Found>();
  const olds = new Map<number, Found>();
  for (const [serial, expected] of issued) {
    const found = markers.get(serial);
    if (found?.length !== 1) return false;
    if (needsEnd(expected)) {
      const end = ends.get(serial);
      if (end?.length !== 1 || !holdsItsContent(found[0].element, end[0].element)) return false;
    }
    if (expected.type === 'slot' || expected.type === 'old') {
      const byBlock = expected.type === 'slot' ? slots : olds;
      if (byBlock.has(expected.blockIndex)) return false;
      byBlock.set(expected.blockIndex, found[0]);
    }
  }
  if (slots.size !== olds.size || [...olds.keys()].some((blockIndex) => !slots.has(blockIndex))) return false;

  for (const [end] of ends.values()) detach(end);
  for (const [serial, expected] of issued) {
    const { element } = (markers.get(serial) as Found[])[0];
    switch (expected.type) {
      case 'block':
      case 'ph':
        element.tagName = COMPONENT_NAMES[expected.type];
        element.properties = { kind: expected.kind, index: expected.blockIndex, serial };
        break;
      case 'part':
        element.tagName = COMPONENT_NAMES.part;
        element.properties = { side: expected.side, index: expected.blockIndex, serial };
        break;
      case 'fold':
        element.tagName = COMPONENT_NAMES.fold;
        element.properties = { index: expected.blockIndex, serial };
        break;
      case 'mark':
        delete element.properties.id;
        break;
      default:
        break;
    }
  }
  for (const [blockIndex, old] of olds) {
    const slot = slots.get(blockIndex) as Found;
    stripAnchors(old.element);
    slot.parent.children.splice(slot.parent.children.indexOf(slot.element), 1, ...old.element.children);
    detach(old);
  }
  return true;
}

/** What the handlers use of the `toHast` state; only `render-mdast.ts` depends on the converter itself. */
interface HandlerState {
  all(node: never): ElementContent[];
  patch(from: never, to: Element): void;
  applyData(from: never, to: Element): unknown;
}

type ChangeViewHandler = (state: HandlerState, node: never) => Element;

export interface ChangeViewRenderer {
  /** The state of one render. `markNodes` runs on the sanitized tree and returns false when the view must not be shown. */
  begin(nonce: string): {
    handlers: Record<string, ChangeViewHandler>;
    markNodes(tree: Root): boolean;
  };
}

type MarkerInput = ChangeMarker extends infer M ? (M extends ChangeMarker ? Omit<M, 'serial'> : never) : never;

export const changeViewRenderer: ChangeViewRenderer = {
  begin(nonce) {
    const issued = new Map<number, ChangeMarker>();
    let serial = 0;

    const element = (tagName: string, marker: ChangeMarker, children: ElementContent[]): Element => ({
      type: 'element',
      tagName,
      properties: { id: changeMarkerId(nonce, marker) },
      children,
    });
    const issue = (input: MarkerInput): ChangeMarker => {
      const marker = { ...input, serial: serial++ } as ChangeMarker;
      issued.set(marker.serial, marker);
      return marker;
    };
    /** A marker element with no content of its own. */
    const point = (input: MarkerInput): Element => element('div', issue(input), []);
    /** A marker element holding the node's children, followed by its end marker. */
    const holder = (state: HandlerState, node: unknown, tagName: string, endTagName: string, input: MarkerInput): Element => {
      const marker = issue(input);
      const content = state.all(node as never);
      return element(tagName, marker, [...content, element(endTagName, { type: 'end', serial: marker.serial }, [])]);
    };

    const handlers: Record<string, ChangeViewHandler> = {
      crowiChangeBlock: (state, node: ChangeBlockNode) => holder(state, node, 'div', 'div', { type: 'block', kind: node.kind, blockIndex: node.blockIndex }),
      crowiChangePart: (state, node: ChangePartNode) => holder(state, node, 'div', 'div', { type: 'part', side: node.side, blockIndex: node.blockIndex }),
      crowiChangeOld: (state, node: ChangeOldNode) => holder(state, node, 'div', 'div', { type: 'old', blockIndex: node.blockIndex }),
      crowiChangeFold: (_state, node: ChangeFoldNode) => point({ type: 'fold', blockIndex: node.blockIndex }),
      crowiChangePlaceholder: (_state, node: ChangePlaceholderNode) => point({ type: 'ph', kind: node.kind, blockIndex: node.blockIndex }),
      crowiChangeSlot: (_state, node: ChangeSlotNode) => point({ type: 'slot', blockIndex: node.blockIndex }),
      [CHANGE_VIEW_INS_NODE_TYPE]: (state, node) => holder(state, node, 'ins', 'span', { type: 'mark', mark: 'ins' }),
      [CHANGE_VIEW_DEL_NODE_TYPE]: (state, node) => holder(state, node, 'del', 'span', { type: 'mark', mark: 'del' }),
      // The author's `~~x~~`: a `del` element always means "removed since you last read" in the change view.
      delete: (state, node) => {
        const result: Element = { type: 'element', tagName: 's', properties: {}, children: state.all(node as never) };
        state.patch(node as never, result);
        return state.applyData(node as never, result) as Element;
      },
    };

    return { handlers, markNodes: (tree) => markChangeNodes(tree, nonce, issued) };
  },
};
