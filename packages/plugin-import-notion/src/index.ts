/** The data import source for Notion, and the conversion of its blocks and properties. */
import type { CrowiPlugin } from '@crowi/plugin-api';

import { version } from '../package.json';
import { CONTRACT_VERSION, createNotionAdapter, NAME, SOURCE_KIND } from './importer';
import { observation } from './observations';

export { convertBlocks, fileSlotDigest } from './blocks';
export { notionDiagnostic } from './diagnostics';
export { type LinkedBody, linkBody, type ReferenceContext, resolveNotionEvidence } from './evidence';
export {
  type PropertyColumn,
  type PropertyValue,
  type Row,
  renderRowProperties,
  renderTablePage,
  type TablePage,
  type TableSection,
} from './properties';
export { joinMarkdown } from './text';
export {
  type BlockNode,
  type ConvertContext,
  type ConvertedMarkdown,
  type EntityKey,
  type EntityKind,
  type FileSlot,
  type HostedFilePolicy,
  type NotionBlock,
  type NotionNumber,
  type NotionTarget,
  NumberLiteral,
  type WrittenLink,
} from './types';

const { check, read } = createNotionAdapter();

const notionImporter = {
  sourceKind: SOURCE_KIND,
  adapter: { name: NAME, version },
  contractVersions: [CONTRACT_VERSION],
  inputs: ['api' as const],
  observation,
  check,
  read,
};

const notionPlugin: CrowiPlugin = { name: NAME, version, importer: notionImporter };

export default notionPlugin;
