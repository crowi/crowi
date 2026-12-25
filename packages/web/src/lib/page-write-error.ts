import { InsufficientScopeErrorSchema, PageNotGrantedErrorSchema, PageWriteNotGrantedErrorSchema } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { errorMessage } from './error-message';

/**
 * The localized reason a page-content write was refused with a 403, or `undefined` when the body is not a refusal this
 * UI knows how to explain (the caller then keeps its existing generic failure message). Only schema-valid bodies are
 * translated; the server's free text is never interpolated into the message.
 */
export function pageWriteErrorMessage(status: number, body: unknown): string | undefined {
  if (status !== 403) return undefined;
  if (PageWriteNotGrantedErrorSchema.safeParse(body).success) return m['errors.page_write_requires_edit']();
  const scope = InsufficientScopeErrorSchema.safeParse(body);
  if (scope.success) {
    const requiredScope = scope.data.error.details?.requiredScope;
    return requiredScope === undefined ? m['errors.write_requires_scope_unknown']() : m['errors.write_requires_scope']({ scope: requiredScope });
  }
  // The old read-refusal shape has no details; a body whose details failed validation above is not that shape.
  const legacy = PageNotGrantedErrorSchema.safeParse(body);
  if (legacy.success && !('details' in (body as { error: object }).error)) return errorMessage('PAGE_NOT_GRANTED');
  return undefined;
}
