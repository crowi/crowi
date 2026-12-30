/**
 * The words this source may report to the diagnostic file of a preparation. They are module constants: nothing here is
 * built from a response, a selection or an input.
 */
import type { ImportConvertResult, ImportDiagnostic, ImportObservationVocabulary, ImportObserve } from '@crowi/import-contract';

const REQUESTS = [
  'users.me',
  'users.get',
  'pages.get',
  'pages.markdown',
  'pages.properties',
  'blocks.children',
  'blocks.get',
  'databases.get',
  'data_sources.get',
  'data_sources.query',
  'comments.list',
  'files.download',
] as const;

export type RequestLabel = (typeof REQUESTS)[number];

/** The block types the conversion knows, the examples of `unsupported.block_type` in the official reference, and folder. */
const BLOCK_TYPES = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'heading_4',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'quote',
  'callout',
  'toggle',
  'code',
  'equation',
  'divider',
  'column_list',
  'column',
  'table',
  'table_row',
  'synced_block',
  'child_page',
  'child_database',
  'link_to_page',
  'image',
  'file',
  'pdf',
  'video',
  'audio',
  'bookmark',
  'embed',
  'link_preview',
  'breadcrumb',
  'table_of_contents',
  'template',
  'tab',
  'meeting_notes',
  'custom_block',
  'custom_page',
  'unsupported',
  'button',
  'form',
  'drive',
  'folder',
] as const;

const PROPERTY_TYPES = [
  'title',
  'rich_text',
  'number',
  'checkbox',
  'select',
  'status',
  'multi_select',
  'date',
  'created_time',
  'last_edited_time',
  'email',
  'phone_number',
  'url',
  'people',
  'created_by',
  'last_edited_by',
  'relation',
  'files',
  'formula',
  'rollup',
  'unique_id',
  'verification',
  'place',
  'button',
  'unsupported',
] as const;

const FRAME_FIELDS = [
  'object',
  'results',
  'results[]',
  'results[].object',
  'results[].id',
  'results[].type',
  'has_more',
  'next_cursor',
  'request_status.type',
] as const;

const OBJECT_FIELDS = [
  'id',
  'type',
  'name',
  'url',
  'parent.type',
  'properties',
  'properties[].id',
  'created_time',
  'last_edited_time',
  'created_by.id',
  'last_edited_by.id',
  'in_trash',
  'is_archived',
  'person.email',
  'bot.workspace_id',
  'data_sources',
  'data_sources[].id',
  'database_parent.type',
  'title',
  'description',
  'markdown',
  'property_item.type',
  'property_item.rollup',
] as const;

/** Where behaviour that the official documents leave open shows up. */
const UNVERIFIED_FIELDS = ['markdown.folder', 'markdown.truncated', 'file.url.host', 'embed.url.signature', 'synced_block.children'] as const;

export type FieldName =
  | (typeof FRAME_FIELDS)[number]
  | (typeof OBJECT_FIELDS)[number]
  | (typeof UNVERIFIED_FIELDS)[number]
  | `block.${string}`
  | `property.${string}`;

export const DIAGNOSTIC_SUFFIXES = [
  'coverage_limit',
  'snapshot_limit',
  'missing_permission',
  'missing_permissions_scope',
  'missing_history',
  'missing_author',
  'missing_dates',
  'date_precision',
  'person_attributes',
  'missing_parent',
  'body_conversion',
  'property_loss',
  'folder_unchecked',
  'file_host_unverified',
  'path_shortened',
  'oversized_file',
  'database_features',
  'omitted_data',
  'unavailable_page_data',
  'outside_selection',
] as const;

export const observation: ImportObservationVocabulary = {
  requests: REQUESTS,
  fields: [
    ...FRAME_FIELDS,
    ...OBJECT_FIELDS,
    ...UNVERIFIED_FIELDS,
    ...BLOCK_TYPES.map((type) => `block.${type}`),
    ...PROPERTY_TYPES.map((type) => `property.${type}`),
  ],
  kinds: { block: BLOCK_TYPES, property: PROPERTY_TYPES },
  diagnostics: DIAGNOSTIC_SUFFIXES.map((suffix) => `import.notion.${suffix}`),
};

export interface ConvertedUnit {
  category: 'block' | 'property';
  /** The type in the source, before any replacement. */
  kind: string;
  /** The `sourceLocation` of its diagnostics. */
  location: string;
}

/** The most one event may count. */
const MAX_COUNT = 10_000;

/** The `convert` events of one page: how many blocks and property values of each type came out how. */
export function reportConversions(
  observe: ImportObserve | undefined,
  units: readonly ConvertedUnit[],
  diagnostics: readonly ImportDiagnostic[],
  substituted: ReadonlySet<string>,
): void {
  if (!observe) return;
  const missing = new Map<string, 'substituted' | 'unsupported'>();
  for (const { sourceLocation, information, conversion } of diagnostics) {
    if (sourceLocation === undefined || information !== 'missing') continue;
    if (conversion?.kind === 'unsupported' || conversion?.kind === 'unreadable') missing.set(sourceLocation, 'unsupported');
    else if (!missing.has(sourceLocation)) missing.set(sourceLocation, 'substituted');
  }
  const counts = new Map<string, { category: ConvertedUnit['category']; kind: string; result: ImportConvertResult; count: number }>();
  for (const { category, kind, location } of units) {
    const result = substituted.has(location) ? 'substituted' : (missing.get(location) ?? 'converted');
    const key = JSON.stringify([category, kind, result]);
    const entry = counts.get(key) ?? { category, kind, result, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  for (const { count, ...event } of counts.values()) {
    for (let left = count; left > 0; left -= MAX_COUNT) observe({ type: 'convert', ...event, count: Math.min(left, MAX_COUNT) });
  }
}
