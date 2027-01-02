/**
 * The wire form of a refused artifact write, shared by the page write path and the artifact attachment upload.
 */
import type { ArtifactWriteRejection } from '@crowi/api-contract';

import { type ArtifactWriteFailure, getArtifactRejectionMessage, sanitizeArtifactTarget, selectArtifactDiagnosticCode } from './ingest';

export const AI_D03_DELIVERY_NOT_CONFIGURED: ArtifactWriteFailure = { ruleId: 'AI-D03', reason: 'ARTIFACT_DELIVERY_NOT_CONFIGURED', httpStatus: 422 };

/** An upload over the embedded artifact size limit, refused before ingest runs. */
export const AI_R01_BODY_TOO_LARGE: ArtifactWriteFailure = { ruleId: 'AI-R01', reason: 'BODY_TOO_LARGE', httpStatus: 422 };

/**
 * `ArtifactWriteFailure` -> the wire `ArtifactWriteRejectionSchema`
 * envelope. `message` comes ONLY from the fixed tables — never a
 * parser/library message or author content — and `diagnosticCode` is kept
 * only when it is valid for the failure's reason.
 */
export function artifactWriteRejectionBody(failure: ArtifactWriteFailure): ArtifactWriteRejection {
  const diagnosticCode = selectArtifactDiagnosticCode(failure.reason, failure.diagnosticCode);
  return {
    error: {
      code: 'ARTIFACT_WRITE_REJECTED',
      reason: failure.reason,
      ruleId: failure.ruleId,
      ...(diagnosticCode === undefined ? {} : { diagnosticCode }),
      message: getArtifactRejectionMessage(failure.reason, diagnosticCode),
      // Ingest already emits a bounded identifier; re-checking at this
      // boundary keeps a future rule that forgets the bound from leaking
      // author content into the response or the log.
      target: sanitizeArtifactTarget(failure.target),
    },
  };
}
