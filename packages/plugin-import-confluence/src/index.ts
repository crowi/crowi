import type { CrowiPlugin } from '@crowi/plugin-api';

import { version } from '../package.json';
import { confluenceImporter } from './importer';

export { convertStorage } from './conversion';
export { attachmentRef, createReferenceContext, linkBody, type ReferenceContext, resolveConfluenceEvidence } from './references';
export { collectUserIds, parseStorage, type StorageTree } from './storage';
export type { AttachmentTarget, Conversion, ConvertedBody, PageSource, PageTarget } from './types';

const confluencePlugin: CrowiPlugin = { name: '@crowi/plugin-import-confluence', version, importer: confluenceImporter };

export default confluencePlugin;
