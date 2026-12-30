/** Every diagnostic this source can emit. It imports no value, so that a consumer's test can list the codes. */
import type { ImportDiagnostic } from '@crowi/plugin-api';

type Loss = 'lost' | 'static';

export interface DiagnosticKind {
  subject: ImportDiagnostic['subject'];
  message: string;
  /** Absent for a note that needs no decision. */
  loss?: { kind: Loss; policy: string };
}

export const DIAGNOSTICS = {
  missing_author: {
    subject: 'other',
    message: 'The source does not record an author.',
    loss: { kind: 'lost', policy: 'The target plan assigns missing authors.' },
  },
  missing_dates: {
    subject: 'other',
    message: 'The source does not record when pages were created or updated.',
    loss: { kind: 'lost', policy: 'The target plan fills in missing dates.' },
  },
  missing_parent: {
    subject: 'other',
    message: 'A folder above this page has no index.md or README.md.',
    loss: { kind: 'lost', policy: 'The target plan keeps the folder path without a parent page.' },
  },
  missing_permission: {
    subject: 'permission',
    message: 'The source has no wiki access rules for this item.',
    loss: { kind: 'lost', policy: 'The target plan sets the access rules.' },
  },
  missing_permissions_scope: {
    subject: 'permission',
    message: 'The source has no access rules for pages or attachments.',
    loss: { kind: 'lost', policy: 'The target plan sets the access rules.' },
  },
  missing_history: {
    subject: 'history-access',
    message: 'Only the current version of the file is available.',
    loss: { kind: 'lost', policy: 'The page is imported as a single revision.' },
  },
  snapshot_limit: {
    subject: 'other',
    message: 'The folder was not read as one atomic snapshot.',
    loss: { kind: 'lost', policy: 'Listing and file fingerprints are compared during the read.' },
  },
  index_wins: { subject: 'other', message: 'The folder has both index.md and README.md; README.md is an ordinary page.' },
  linked_image: {
    subject: 'body-conversion',
    message: 'A linked image was rewritten as HTML.',
    loss: { kind: 'static', policy: 'Both the link and the image address are kept.' },
  },
  unused_asset: { subject: 'other', message: 'No page refers to this file.' },
  outside_selection: { subject: 'other', message: 'This file or folder is outside the selection.' },
  unavailable_page_data: {
    subject: 'other',
    message: 'The source has no metadata about comments or other data attached to pages.',
    loss: { kind: 'lost', policy: 'Only page bodies and attachments are imported.' },
  },
} satisfies Record<string, DiagnosticKind>;

export const MARKDOWN_DIAGNOSTIC_CODES: readonly string[] = Object.keys(DIAGNOSTICS).map((suffix) => `import.markdown.${suffix}`);
