/** Fragments in the shape `GET /pages/{page_id}/changes` returns them. */
import type { ChangeViewBlock } from '@crowi/api-contract';

export const text = (value: string) => ({ type: 'text', value });
export const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children });
export const heading = (value: string, id?: string, depth = 2) => ({
  type: 'heading',
  depth,
  ...(id ? { data: { hProperties: { id } } } : {}),
  children: [text(value)],
});
export const link = (url: string, ...children: unknown[]) => ({ type: 'link', url, children });
export const list = (...children: unknown[]) => ({ type: 'list', ordered: false, spread: false, children });
export const listItem = (...children: unknown[]) => ({ type: 'listItem', spread: false, children });
export const table = (...children: unknown[]) => ({ type: 'table', children });
export const row = (...children: unknown[]) => ({ type: 'tableRow', children });
export const cell = (...children: unknown[]) => ({ type: 'tableCell', children });
export const code = (value: string) => ({ type: 'code', lang: 'ts', value });
export const html = (value: string) => ({ type: 'html', value });
export const generated = (value: string) => ({ type: 'html', value, data: { g: 1 } });
export const diagram = () => ({ type: 'html', value: '<img src="data:image/svg+xml;base64,AA==" alt="d">', data: { g: 1, crowiDiagram: {} } });
export const definition = (identifier: string, url: string) => ({ type: 'definition', identifier, label: identifier, url });
export const footnoteDefinition = (identifier: string, value: string) => ({
  type: 'footnoteDefinition',
  identifier,
  label: identifier,
  children: [paragraph(text(value))],
});
export const ins = (...children: unknown[]) => ({ type: 'crowiChangeIns', data: { hName: 'ins' }, children });
export const del = (...children: unknown[]) => ({ type: 'crowiChangeDel', data: { hName: 'del' }, children });

export const unchanged = (node: unknown): ChangeViewBlock => ({ kind: 'unchanged', node, inline: false });
export const added = (node: unknown): ChangeViewBlock => ({ kind: 'added', node, inline: false });
export const deleted = (previous: unknown): ChangeViewBlock => ({ kind: 'deleted', previous, inline: false });
export const changed = (value: { node: unknown; previous: unknown; marked?: unknown }): ChangeViewBlock => ({
  kind: 'changed',
  inline: value.marked !== undefined,
  ...value,
});
