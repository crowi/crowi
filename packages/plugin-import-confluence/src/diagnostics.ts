/** Every diagnostic this source adds to those of the SDK. Messages and policies are fixed words, never content. */
import { canonicalJson, IMPORT_LIMITS, type ImportDiagnostic, type ImportSink, sha256Hex, sourceDiagnostic } from '@crowi/import-contract';

interface Kind {
  subject: ImportDiagnostic['subject'];
  message: string;
  information: ImportDiagnostic['information'];
  /** Absent for a note that needs no decision, and for the two the plan settles by assigning a value. */
  conversion?: NonNullable<ImportDiagnostic['conversion']>;
  /** `false` for an informative note. */
  decision?: false;
}

const lost = (policy: string): NonNullable<ImportDiagnostic['conversion']> => ({ kind: 'lost', policy });
const changed = (policy: string): NonNullable<ImportDiagnostic['conversion']> => ({ kind: 'static', policy });

export const DIAGNOSTICS = {
  coverage_limit: {
    subject: 'other',
    message:
      'Only what the authenticated account can see was read. Pages it cannot see, and non-page items without pages below them, are not counted. The instance and dataset names are those the operator gave.',
    information: 'missing',
    conversion: lost('Only what the account can see is imported.'),
  },
  snapshot_limit: {
    subject: 'other',
    message: 'The source was not read as one atomic snapshot.',
    information: 'missing',
    conversion: lost('Listings and content are compared again before the bundle is sealed.'),
  },
  missing_permission: {
    subject: 'permission',
    message: 'The access rules of the source were not requested.',
    information: 'missing',
    conversion: lost('The target plan sets the access rules.'),
  },
  missing_permissions_scope: {
    subject: 'permission',
    message: 'The access rules of attachments were not requested.',
    information: 'missing',
    conversion: lost('The target plan sets the access rules.'),
  },
  missing_history: {
    subject: 'history-access',
    message: 'Current version: unknown; prior versions not requested',
    information: 'missing',
    conversion: lost('The page is imported as a single revision.'),
  },
  missing_author: {
    subject: 'other',
    message: 'The source does not give an author.',
    information: 'missing',
  },
  missing_dates: {
    subject: 'other',
    message: 'The source does not give a date.',
    information: 'missing',
    conversion: lost('The date is left unknown.'),
  },
  date_precision: {
    subject: 'other',
    message: 'A date was reduced to milliseconds.',
    information: 'transformed',
    conversion: changed('The date is kept to the millisecond.'),
  },
  person_attributes: {
    subject: 'other',
    message: 'The source does not give an attribute of some people.',
    information: 'missing',
    conversion: lost('The reason is recorded on each person.'),
  },
  missing_parent: {
    subject: 'other',
    message: 'The parent of this page cannot be read.',
    information: 'missing',
  },
  missing_homepage: {
    subject: 'other',
    message: 'The homepage of a space cannot be read.',
    information: 'missing',
    conversion: lost('The pages of the space keep their own place.'),
  },
  hierarchy_projection: {
    subject: 'other',
    message: 'The page was placed differently from the source so that the space keeps one top page.',
    information: 'transformed',
    conversion: changed('The homepage is the top of the space.'),
  },
  path_shortened: {
    subject: 'other',
    message: 'A title or path was shortened or replaced to fit the path limits. The full title is kept on the page.',
    information: 'transformed',
    conversion: changed('The path is shortened.'),
  },
  body_conversion: {
    subject: 'body-conversion',
    message: 'Part of the body is written in another form.',
    information: 'missing',
    conversion: lost('visible-text'),
  },
  oversized_file: {
    subject: 'other',
    message: 'An attachment is too large to import.',
    information: 'missing',
    conversion: lost('The attachment is not imported.'),
  },
  unavailable_file: {
    subject: 'other',
    message: 'An attachment could not be downloaded.',
    information: 'missing',
    conversion: lost('The attachment is not imported.'),
  },
  omitted_data: {
    subject: 'omitted-page-data',
    message: 'Confirmed omitted count: 1',
    information: 'missing',
    conversion: lost('The item is not imported.'),
  },
  unavailable_page_data: {
    subject: 'other',
    message: 'Omitted data: count unknown',
    information: 'missing',
    conversion: lost('This kind of data is not imported.'),
  },
  empty_space: {
    subject: 'other',
    message: 'The space has no current page.',
    information: 'none',
    decision: false,
  },
} satisfies Record<string, Kind>;

export type Suffix = keyof typeof DIAGNOSTICS;

export const CONFLUENCE_DIAGNOSTIC_CODES: readonly string[] = Object.keys(DIAGNOSTICS).map((suffix) => `import.confluence.${suffix}`);

export interface DiagnosticSubject {
  sourceRef?: NonNullable<ImportDiagnostic['sourceRef']>;
  sourceLocation?: string;
  detailKey?: string;
  message?: string;
  omittedDataKind?: string;
  /** Only for `body_conversion`, which is transformed or lost by the case. */
  information?: 'missing' | 'transformed';
  /** Only for `body_conversion`: a kind other than the default of the information. */
  conversionKind?: 'unreadable';
}

/** Sends one diagnostic and gives its id. The same subject gives the same id. */
export async function emitDiagnostic(sink: Pick<ImportSink, 'record'>, suffix: Suffix, subject: DiagnosticSubject = {}): Promise<string> {
  const diagnostic = buildDiagnostic(suffix, subject);
  await sink.record(diagnostic);
  return diagnostic.id;
}

function buildDiagnostic(suffix: Suffix, subject: DiagnosticSubject = {}): ImportDiagnostic {
  const kind: Kind = DIAGNOSTICS[suffix];
  const { sourceRef, sourceLocation = null, detailKey = null, message = kind.message, omittedDataKind } = subject;
  const information = subject.information ?? kind.information;
  if (suffix === 'body_conversion') {
    return sourceDiagnostic('confluence', {
      suffix,
      subject: kind.subject,
      sourceRef: sourceRef ?? null,
      sourceLocation,
      detailKey,
      message,
      information: information === 'transformed' ? 'transformed' : 'missing',
      conversion: { kind: subject.conversionKind ?? (information === 'transformed' ? 'static' : 'lost'), policy: 'visible-text' },
    });
  }
  const digest = sha256Hex(canonicalJson([sourceRef ?? null, sourceLocation, detailKey], IMPORT_LIMITS.lineBytes - 1));
  const decision = kind.decision !== false;
  return {
    kind: 'diagnostic',
    id: `confluence:${suffix}:${digest}`,
    code: `import.confluence.${suffix}`,
    severity: decision ? 'warning' : 'info',
    message,
    information,
    subject: kind.subject,
    ...(sourceRef ? { scope: 'entity' as const, sourceRef } : { scope: 'selection' as const }),
    ...(sourceLocation !== null && { sourceLocation }),
    ...(omittedDataKind !== undefined && { omittedDataKind }),
    ...(kind.conversion && { conversion: { ...kind.conversion } }),
    disposition: decision ? 'requires-decision' : 'info',
    decisionScope: decision ? 'target-plan' : 'none',
  };
}
