import type { RevisionListRow as ContractRevisionListRow } from '@crowi/api-contract';

import type { RevisionDetailRow } from 'src/repository/revision-repository';

import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';

export type RevisionResponseSource = Pick<RevisionDetailRow, 'id' | 'path' | 'format' | 'author' | 'editVia' | 'createdAt' | 'dateKnown' | 'contentType'>;

// Stored values are passed through as they are (the public schema is stricter than legacy rows), so the
// registration side narrows to the published type only at the `c.json` boundary.
export type RevisionBaseJson = Omit<ContractRevisionListRow, 'editVia' | 'contentType'> & { editVia?: string | null; contentType: string };

// Epoch fallback (not "now") so a row missing timestamps doesn't look like it was just created.
const EPOCH_ISO = new Date(0).toISOString();

export const toRevisionBaseResponse = (source: RevisionResponseSource): RevisionBaseJson => ({
  _id: source.id,
  path: source.path,
  format: source.format || 'markdown',
  author: source.author ? toNormalizedPageUser(source.author) : null,
  ...(source.editVia !== undefined ? { editVia: source.editVia } : {}),
  createdAt: toISOStringOrNull(source.createdAt) || EPOCH_ISO,
  ...(source.dateKnown === false ? { dateKnown: false as const } : {}),
  contentType: source.contentType ?? 'markdown',
});

export const toRevisionBodyResponse = (source: RevisionResponseSource & { body: string }): RevisionBaseJson & { body: string } => ({
  ...toRevisionBaseResponse(source),
  body: source.body,
});
