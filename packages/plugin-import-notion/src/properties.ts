/** Property values of a database as tables: one row page's own values, or all rows of a page that holds a table. */
import { decodeBundleRef } from '@crowi/import-contract';

import { placeFile } from './blocks';
import { asArray, asBoolean, asObject, asString, asUuid, invalidResponse, locateFailure, numberText, optionalBoolean, optionalString } from './input';
import {
  type Atom,
  Collector,
  cleanText,
  MarkdownWriter,
  plainAtom,
  plainTextOf,
  renderAtoms,
  renderPlain,
  renderRichText,
  sourceLinkAtoms,
  targetTitle,
} from './text';
import type { ConvertContext, ConvertedMarkdown, EntityKind } from './types';

export interface PropertyColumn {
  id: string;
  name: string;
}

/** The official page property value. */
export type PropertyValue = { id: string; type: string; [payload: string]: unknown };

export interface Row {
  pageId: string;
  title: readonly unknown[];
  archived: boolean;
  /** Keyed by property id. */
  values: ReadonlyMap<string, PropertyValue>;
  /** Ids of the properties whose value could not be read in full. */
  incomplete: ReadonlySet<string>;
}

export interface TableSection {
  dataSourceId: string;
  title?: readonly unknown[];
  description?: readonly unknown[];
  columns: readonly PropertyColumn[];
  rows: readonly Row[];
}

export interface TablePage {
  description: readonly unknown[];
  sections: readonly TableSection[];
  links: readonly { kind: EntityKind; id: string }[];
}

const CELL = { table: true, br: true } as const;
const EMPTY = '—';
const UNAVAILABLE = '取得不可';
const ARCHIVED = 'アーカイブ済み';
const RELATED = new Set(['relation', 'rollup', 'formula']);
const RELATED_NOTICE = '[Notion: 共有されていない関連先の値は含まれていないことがあります]';

interface Cell {
  out: Collector;
  writer: MarkdownWriter;
  /** A table of many rows shows text only. */
  summary: boolean;
  /** The property being written, for files. */
  propertyId: string;
  /** The position of its next file; a rollup holds several lists of files. */
  nextSlot: number;
  /** The row being written, for the place of a failure. */
  row: string | null;
}

const atoms = (cell: Cell, list: readonly Atom[]): string => renderAtoms(list, cell.out, CELL);
const text = (cell: Cell, value: string): string => (value === '' ? EMPTY : renderPlain(value, cell.out, CELL));
const lines = (values: readonly string[]): string => (values.length === 0 ? EMPTY : values.join('<br>'));
const cleaned = (cell: Cell, value: unknown): string => cleanText(value, cell.out);

const entityLink = (cell: Cell, kind: 'page' | 'user', id: string, label: string, prefix?: string): string =>
  atoms(cell, [plainAtom(label, { link: `notion:${kind}/${id}`, single: true, prefix })]);

function person(cell: Cell, value: unknown): string {
  const user = asObject(value);
  const id = asUuid(user.id);
  const name = user.object === 'group' ? undefined : cell.out.context.people.get(id);
  const own = name ?? optionalString(user.name);
  if (user.object === 'group') return text(cell, cleaned(cell, own ?? `Notion group ${id}`));
  const label = cleaned(cell, own ?? `Notion user ${id}`);
  if (cell.summary) return text(cell, label);
  cell.out.addPerson(id);
  return entityLink(cell, 'user', id, label, '@');
}

function date(cell: Cell, value: unknown): string {
  if (value === null || value === undefined) return EMPTY;
  const { start, end, time_zone } = asObject(value);
  const optional = (part: unknown): string | null => (part === undefined || part === null ? null : cleaned(cell, part));
  const zone = optional(time_zone);
  const until = optional(end);
  return text(cell, `${cleaned(cell, start)}${until === null ? '' : ` → ${until}`}${zone === null ? '' : ` (${zone})`}`);
}

function file(cell: Cell, value: unknown, slot: number): string {
  const item = asObject(value);
  const name = optionalString(item.name);
  const fileName = name === null ? null : cleaned(cell, name);
  const type = asString(item.type);
  if (cell.summary) {
    if (fileName) return text(cell, fileName);
    if (type === 'external') {
      const url = cleaned(cell, asObject(item.external).url);
      if (url !== '') return text(cell, url);
    }
    if (type === 'file') {
      const derived = cell.out.context.hostedFiles.filenameFromUrl(asString(asObject(item.file).url));
      return text(cell, cleaned(cell, derived === null ? `file-${cell.propertyId}-${slot}` : derived));
    }
  } else {
    const markdown = placeFile(
      {
        file: item,
        name: fileName,
        blockId: null,
        propertyId: cell.propertyId,
        slot,
        kind: 'property',
        caption: '',
        lastEditedTime: null,
        authorId: null,
        table: true,
      },
      cell.out,
    );
    if (markdown !== null) return markdown;
  }
  cell.out.propertyLoss('property-unsupported');
  return unavailableType(cell, type);
}

function unavailableType(cell: Cell, type: string): string {
  return text(cell, `${UNAVAILABLE} (${/^[a-z0-9_]{1,64}$/.test(type) ? type : 'unknown'})`);
}

/** Formula and rollup results; `value` carries its type in `type`. */
function typedResult(cell: Cell, value: unknown): string {
  if (value === null || value === undefined) return EMPTY;
  const result = asObject(value);
  const type = asString(result.type);
  if (type === 'date') return date(cell, result.date);
  if (type === 'string') return text(cell, result.string === null ? '' : cleaned(cell, result.string));
  if (type === 'number') return result.number === null ? EMPTY : text(cell, numberText(result.number));
  if (type === 'boolean') return result.boolean === null ? EMPTY : text(cell, String(asBoolean(result.boolean)));
  cell.out.propertyLoss('property-unavailable');
  return UNAVAILABLE;
}

/** A value as the Markdown of one table cell. */
function renderValue(cell: Cell, value: unknown, nested = false): string {
  const property = asObject(value);
  const type = asString(property.type);
  const payload = property[type];
  if (payload === undefined && (type === 'date' || type === 'formula')) throw invalidResponse();
  switch (type) {
    case 'title':
    case 'rich_text':
      if (asArray(payload).length === 0) return EMPTY;
      if (cell.summary) return text(cell, plainTextOf(payload, cell.out));
      return renderRichText(payload, cell.out, CELL) || EMPTY;
    case 'number':
      return payload === null ? EMPTY : text(cell, numberText(payload));
    case 'checkbox':
      return String(asBoolean(payload));
    case 'select':
    case 'status':
      return payload === null ? EMPTY : text(cell, cleaned(cell, asObject(payload).name));
    case 'multi_select':
      return lines(asArray(payload).map((option) => text(cell, cleaned(cell, asObject(option).name))));
    case 'date':
      return date(cell, payload);
    case 'created_time':
    case 'last_edited_time':
    case 'email':
    case 'phone_number':
      return payload === null ? EMPTY : text(cell, cleaned(cell, payload));
    case 'url': {
      if (payload === null || payload === '') return EMPTY;
      const url = cleaned(cell, payload);
      if (cell.summary) return text(cell, url);
      return atoms(cell, sourceLinkAtoms([plainAtom(url)], url, cell.out));
    }
    case 'people':
      return lines(asArray(payload).map((user) => person(cell, user)));
    case 'created_by':
    case 'last_edited_by':
      return payload === null ? EMPTY : person(cell, payload);
    case 'relation':
      return lines(
        asArray(payload).map((related) => {
          const id = asUuid(asObject(related).id);
          const label = targetTitle('page', id, cell.out) || id;
          return cell.summary ? text(cell, label) : entityLink(cell, 'page', id, label);
        }),
      );
    case 'files':
      return lines(asArray(payload).map((item) => file(cell, item, cell.nextSlot++)));
    case 'formula':
      return typedResult(cell, payload);
    case 'rollup': {
      if (payload === null) return EMPTY;
      const rollup = asObject(payload);
      if (rollup.type !== 'array') return typedResult(cell, rollup);
      if (nested) {
        cell.out.propertyLoss('property-unsupported');
        return unavailableType(cell, type);
      }
      return lines(asArray(rollup.array).map((element) => renderValue(cell, element, true)));
    }
    case 'unique_id': {
      if (payload === null) return EMPTY;
      const { prefix, number } = asObject(payload);
      if (number === null) return EMPTY;
      const head = optionalString(prefix);
      return text(cell, head === null ? numberText(number) : `${cleaned(cell, head)}-${numberText(number)}`);
    }
    case 'verification': {
      if (payload === null) return EMPTY;
      const verification = asObject(payload);
      const state = text(cell, cleaned(cell, verification.state));
      return verification.date === null || verification.date === undefined ? state : `${state}<br>${date(cell, verification.date)}`;
    }
    case 'place': {
      if (payload === null) return EMPTY;
      const { name, address, lat, lon } = asObject(payload);
      const coordinates = [lat, lon].filter((part) => part !== undefined && part !== null).map(numberText);
      return lines(
        [optionalString(name), optionalString(address), coordinates.join(', ')]
          .filter((part): part is string => !!part)
          .map((part) => text(cell, cleaned(cell, part))),
      );
    }
    case 'unsupported':
      cell.out.propertyLoss('property-unsupported');
      return UNAVAILABLE;
    default:
      cell.out.propertyLoss('property-unsupported');
      return unavailableType(cell, type);
  }
}

/** The cell of one property of one row, with what is missing marked. */
function cellOf(cell: Cell, row: Row, column: string, location: string): string {
  cell.out.location = `${location}/${column}`;
  cell.propertyId = column;
  cell.nextSlot = 0;
  const value = row.values.get(column);
  if (value !== undefined) asObject(value);
  const incomplete = row.incomplete.has(column) || (value?.type === 'relation' && optionalBoolean(value.has_more));
  if (value === undefined) {
    cell.out.propertyLoss('property-unavailable');
    return UNAVAILABLE;
  }
  const markdown = renderValue(cell, value);
  if (!incomplete) return markdown;
  cell.out.propertyLoss('property-incomplete');
  return markdown === EMPTY ? UNAVAILABLE : `${markdown}<br>${UNAVAILABLE}`;
}

/** The given columns followed by the values no column names, in id order. */
function allColumns(columns: readonly PropertyColumn[], rows: readonly Row[], out: Collector): { columns: PropertyColumn[]; extra: Set<string> } {
  const known = new Set(columns.map((column) => column.id));
  const extra = new Set<string>();
  for (const row of rows) for (const id of row.values.keys()) if (!known.has(id)) extra.add(id);
  const all = [...columns, ...[...extra].sort().map((id) => ({ id, name: id }))];
  // An id reaches diagnostics and fallback file names, so it is held to the same rules as other source strings.
  for (const column of all) cleanText(column.id, out);
  return { columns: all, extra };
}

const rowLine = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

function writeHeader(writer: MarkdownWriter, cells: readonly string[]): void {
  writer.block(rowLine(cells), `|${' --- |'.repeat(cells.length)}`);
}

function writeRelatedNotice(cell: Cell, rows: readonly Row[], location: string): void {
  if (!rows.some((row) => [...row.values.values()].some((value) => RELATED.has(asString(asObject(value).type))))) return;
  cell.writer.block(renderPlain(RELATED_NOTICE, cell.out));
  cell.out.propertyLoss('related-not-shared', location);
}

export function renderRowProperties(row: Row, columns: readonly PropertyColumn[], context: ConvertContext): ConvertedMarkdown {
  const out = new Collector(context);
  const writer = new MarkdownWriter(context.limits.bodyBytes);
  const cell: Cell = { out, writer, summary: false, propertyId: '', nextSlot: 0, row: null };
  try {
    return writeRowProperties(cell, row, columns);
  } catch (error) {
    throw locateFailure(error, out.location, cell.row);
  }
}

function writeRowProperties(cell: Cell, row: Row, columns: readonly PropertyColumn[]): ConvertedMarkdown {
  const { out, writer } = cell;
  const pageId = asUuid(row.pageId);
  cell.row = pageId;
  const all = allColumns(columns, [row], out);
  if (all.columns.length > 0 || row.archived) {
    writeHeader(writer, ['項目', '値']);
    for (const column of all.columns) {
      out.location = `${pageId}/${column.id}`;
      if (all.extra.has(column.id)) out.propertyLoss('property-unknown-column');
      const name = text(cell, cleaned(cell, column.name));
      writer.line(rowLine([name, cellOf(cell, row, column.id, pageId)]));
    }
    if (row.archived) writer.line(rowLine([ARCHIVED, 'はい']));
    writeRelatedNotice(cell, [row], pageId);
  }
  return out.result(writer.text());
}

function writeSection(cell: Cell, section: TableSection): void {
  const { out, writer } = cell;
  const sourceId = asUuid(section.dataSourceId);
  out.location = sourceId;
  if (section.title) {
    const title = renderRichText(section.title, out, { br: true });
    if (title !== '') {
      writer.block(`## ${title}`);
    }
  }
  if (section.description) writeRich(cell, section.description);

  const rows = section.rows.map((row) => ({ row, id: asUuid(row.pageId) })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const all = allColumns(section.columns, section.rows, out);
  const archived = section.rows.some((row) => row.archived);
  writeHeader(writer, [
    '行',
    ...all.columns.map((column) => {
      out.location = `${sourceId}/${column.id}`;
      if (all.extra.has(column.id)) out.propertyLoss('property-unknown-column');
      return text(cell, cleaned(cell, column.name));
    }),
    ...(archived ? [ARCHIVED] : []),
  ]);
  for (const { row, id } of rows) {
    // A title that fails is a failure of the row.
    cell.row = id;
    out.location = id;
    const title = plainTextOf(row.title, out) || `Untitled (${id.slice(0, 8)})`;
    const cells = [entityLink(cell, 'page', id, title)];
    for (const column of all.columns) cells.push(cellOf(cell, row, column.id, sourceId));
    if (archived) cells.push(row.archived ? 'はい' : EMPTY);
    writer.line(rowLine(cells));
  }
  cell.row = null;
  writeRelatedNotice(cell, section.rows, sourceId);
}

function writeRich(cell: Cell, value: readonly unknown[]): void {
  const markdown = renderRichText(value, cell.out);
  if (markdown !== '') cell.writer.block(markdown);
}

export function renderTablePage(page: TablePage, context: ConvertContext): ConvertedMarkdown {
  const out = new Collector(context);
  const writer = new MarkdownWriter(context.limits.bodyBytes);
  const cell: Cell = { out, writer, summary: true, propertyId: '', nextSlot: 0, row: null };
  try {
    return writeTablePage(cell, page);
  } catch (error) {
    throw locateFailure(error, out.location, cell.row);
  }
}

function writeTablePage(cell: Cell, page: TablePage): ConvertedMarkdown {
  const { out, writer } = cell;
  const pageLocation = decodeBundleRef(out.context.page).sourceId;
  out.location = pageLocation;
  writeRich(cell, page.description);
  for (const section of page.sections) writeSection(cell, section);

  out.location = pageLocation;
  page.links.forEach(({ kind, id }) => {
    const uuid = asUuid(id);
    const address = `notion:${kind === 'data_source' ? 'data-source' : kind}/${uuid}`;
    const label = targetTitle(kind, uuid, out) || `Notion ${kind} ${uuid}`;
    writer.begin('bullet');
    writer.line(`- ${renderAtoms([plainAtom(label, { link: address, single: true })], out, { br: true })}`);
  });
  return out.result(writer.text());
}
