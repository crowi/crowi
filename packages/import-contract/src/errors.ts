import type { BundleRef, StreamKind } from './source-ref';

const MESSAGES = {
  'import.bundle.unsealed': 'The bundle is not sealed.',
  'import.bundle.layout': 'The bundle directory has an unexpected layout or protection.',
  'import.bundle.io': 'A file operation on the bundle failed.',
  'import.bundle.seal_uncertain': 'The bundle was published but its durability is unknown.',
  'import.bundle.unsupported_schema_version': 'The bundle schema version is not supported.',
  'import.bundle.unknown_required_feature': 'The bundle requires an unsupported feature.',
  'import.bundle.invalid_schema': 'A value does not match the bundle schema.',
  'import.bundle.unknown_field': 'A value has an undefined field.',
  'import.bundle.noncanonical': 'The bytes are not canonical JSON.',
  'import.bundle.digest_mismatch': 'A digest does not match.',
  'import.bundle.size_mismatch': 'A size does not match.',
  'import.bundle.count_mismatch': 'A record count does not match.',
  'import.ref.invalid': 'A source reference is invalid.',
  'import.revision.order': 'Revisions are out of order.',
  'import.link.order': 'Links are out of order.',
  'import.link.parse_failed': 'The body could not be parsed.',
  'import.link.unlocated_destination': 'A destination of the body cannot be located.',
  'import.link.overlap': 'Destinations of the body overlap.',
  'import.link.missing_destination': 'A destination of the body has no link record.',
  'import.link.extra_destination': 'A link record has no destination in the body.',
  'import.link.destination_mismatch': 'A link record does not match its destination.',
  'import.link.invalid_classification': 'A link classification contradicts its destination.',
  'import.bound.exceeded': 'A size limit was exceeded.',
  'import.checkpoint.unsupported': 'This bundle cannot be resumed.',
  'import.checkpoint.mismatch': 'The checkpoint belongs to a different extraction.',
  'import.checkpoint.invalid': 'The checkpoint is missing or damaged.',
  'import.bundle.state': 'The operation is not allowed in the current state.',
  'import.bundle.aborted': 'The operation was cancelled.',
  'import.bundle.incomplete': 'The extraction is not complete.',
  'import.source.invalid_selection': 'The source selection is invalid.',
  'import.source.no_pages': 'The selection has no pages. Review what is selected.',
  'import.source.unavailable': 'The source is not usable.',
  'import.source.read_failed': 'The source could not be read.',
  'import.source.unsupported_entry': 'The source has an unsupported entry.',
  'import.source.invalid_encoding': 'A source name or text has an invalid encoding.',
  'import.source.changed': 'The source changed during reading.',
  'import.source.access_denied': 'The source refused access. Check the credentials and what they may read.',
  'import.source.invalid_response': 'The source returned an unexpected response.',
  'import.source.result_limit': 'The source cannot return everything selected. Select a smaller part.',
  'import.source.credential_in_content': 'A source URL contains credentials. Remove them from the source.',
  'import.input.output_overlap': 'The output directory must be outside the input directory.',
  'import.validation.duplicate_natural_key': 'A natural key is used more than once.',
  'import.validation.duplicate_ref': 'A reference is used more than once.',
  'import.validation.duplicate_diagnostic_id': 'A diagnostic ID is used more than once.',
  'import.validation.unresolved_ref': 'A referenced record does not exist.',
  'import.validation.wrong_ref_kind': 'A reference points at the wrong kind of record.',
  'import.validation.diagnostic_reference_missing': 'A referenced diagnostic does not exist.',
  'import.validation.diagnostic_reference_mismatch': 'A referenced diagnostic does not describe what refers to it.',
  'import.validation.parent_cycle': 'Pages form a parent cycle.',
  'import.validation.parent_missing_diagnostic': 'A missing parent has no diagnostic.',
  'import.validation.page_revision_missing': 'A page has no revision.',
  'import.validation.current_revision_mismatch': 'The current revision of a page does not match.',
  'import.validation.history_capability_mismatch': 'The history capability contradicts the revisions.',
  'import.validation.history_access_claim_invalid': 'The history access claim cannot be proven.',
  'import.validation.history_access_diagnostic_missing': 'A history access that needs a decision has no diagnostic.',
  'import.validation.history_order_decision_missing': 'A converted history order has no decision.',
  'import.validation.policy_missing': 'A page or attachment has no policy.',
  'import.validation.attachment_access_mismatch': 'An attachment contradicts the access of its policy.',
  'import.validation.attachment_blob_mismatch': 'An attachment does not match its file.',
  'import.validation.unreferenced_blob': 'A file of the bundle is used by no attachment.',
  'import.validation.coverage_contradiction': 'A declared coverage contradicts the records.',
  'import.validation.coverage_loss_missing': 'An incomplete coverage has no loss diagnostic.',
  'import.validation.link_diagnostic_mismatch': 'The diagnostic of an unresolved link does not match the link.',
  'import.validation.diagnostic_target_invalid': 'A diagnostic has a target its subject does not allow.',
  'import.validation.decision_target_invalid': 'An extraction decision does not fit its diagnostic.',
  'import.validation.blocking_decision_missing': 'A blocking loss has no extraction decision.',
  'import.validation.blocking_not_releasable': 'A blocking diagnostic cannot be accepted.',
  'import.validation.snapshot_diagnostic_missing': 'A snapshot that is not point-in-time has no gap diagnostic.',
  'import.validation.missing_record_diagnostic': 'A missing person has no diagnostic.',
} as const;

export type ImportBundleErrorCode = keyof typeof MESSAGES;

export const isImportBundleErrorCode = (code: unknown): code is ImportBundleErrorCode => typeof code === 'string' && Object.hasOwn(MESSAGES, code);

export interface ImportBundleErrorContext {
  stream?: StreamKind;
  line?: number;
  ref?: BundleRef;
  diagnosticId?: string;
  sha256?: string;
  field?: string;
  limit?: number;
  /** UTF-16 offset in a revision body. */
  offset?: number;
}

/**
 * The only error this library throws. It deliberately carries no `cause` and no
 * input value, so bundle content and paths never reach a log through it.
 */
export class ImportBundleError extends Error {
  readonly code: ImportBundleErrorCode;
  readonly context: ImportBundleErrorContext;

  constructor(code: ImportBundleErrorCode, context: ImportBundleErrorContext = {}) {
    super(MESSAGES[code]);
    this.name = 'ImportBundleError';
    this.code = code;
    this.context = context;
  }
}
