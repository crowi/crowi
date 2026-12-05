import type { Types } from 'mongoose';

/**
 * The wire bodies of a hierarchy creation that did not publish in the request (RFC-0026 C-4), shared by the page
 * and draft handlers so both map the model outcomes the same way. A body carries the Page id and a fixed code only.
 */

export type CreationRefusal = 'scope-changed' | 'path-conflict' | 'cancelled' | 'not-cancellable';

const CODES = {
  'scope-changed': { code: 'CREATION_SCOPE_CHANGED', message: 'The place this page was accepted under has changed. Cancel it or create it again.' },
  'path-conflict': { code: 'PATH_CONFLICT', message: 'Another page already holds this path. Cancel this creation or create it at another path.' },
  cancelled: { code: 'CREATION_CANCELLED', message: 'This page creation was cancelled.' },
  'not-cancellable': { code: 'CREATION_NOT_CANCELLABLE', message: 'This page creation has published or may have published, and cannot be cancelled.' },
} as const;

export function creationConflictBody<R extends CreationRefusal>(refusal: R, pageId: Types.ObjectId | string) {
  const { code, message } = CODES[refusal];
  return { error: { code: code as (typeof CODES)[R]['code'], message, details: { pageId: String(pageId) } } };
}

export const creationPendingBody = (pageId: Types.ObjectId | string) => ({ outcome: 'pending' as const, pageId: String(pageId) });
export const creationReceiptBody = (pageId: Types.ObjectId | string) => ({ outcome: 'created' as const, pageId: String(pageId) });
export const creationCancelledBody = (pageId: Types.ObjectId | string) => ({ outcome: 'cancelled' as const, pageId: String(pageId) });
