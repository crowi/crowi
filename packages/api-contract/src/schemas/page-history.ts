import { z } from '@hono/zod-openapi';

import { BoundRoleNamesSchema, BoundUserNamesSchema, PageAccessBindingSchema } from './admin/access';
import { PageUserSchema } from './page';
import { PageAccessInheritedFromSchema } from './page-access';

/** One binding as an `access_policy_changed` entry stores it: a principal by id, never by name. */
export interface PageAccessHistoryBinding {
  principalType: 'role' | 'user' | 'linkClaimant';
  principalId: string;
  level: 'none' | 'read' | 'comment' | 'edit' | 'manage';
}

/**
 * The bindings in effect on one side of an `access_policy_changed` entry, and where they came from: the Page's own
 * policy, the root policy, or an ancestor anchor named by id. The link holder is the `linkClaimant` binding.
 */
export interface PageAccessHistorySide {
  source: 'own' | 'root' | 'ancestor';
  /** Present exactly when `source` is `ancestor`. */
  ancestorPageId?: string;
  bindings: PageAccessHistoryBinding[];
}

/** Kind-specific payloads shared by event writers and history readers. */
export interface PageHistoryPayloadByKind {
  page_created: { path: string; grant: number; status: 'published' | 'draft' };
  page_renamed: { fromPath: string; toPath: string; redirectCreated: boolean; subtree: boolean };
  visibility_changed: { fromGrant: number; toGrant: number };
  page_trashed: { fromPath: string; toPath: string };
  page_restored: { fromPath: string; toPath: string };
  draft_published: { fromStatus: 'draft'; toStatus: 'published' };
  /**
   * RFC-0026 S-3: the anchor's own policy was installed, replaced or removed, with the bindings in effect before and
   * after. `before` and `after` are present together or not at all: an entry written before they were recorded, or
   * whose predecessor snapshot could not be read, has neither.
   */
  access_policy_changed: {
    action: 'install' | 'replace' | 'remove';
    operationId: string;
    before?: PageAccessHistorySide;
    after?: PageAccessHistorySide;
  };
}

/**
 * RFC-0021 Phase 3 — the merged page timeline.
 *
 * Content revisions and metadata events are two collections that a reader sees
 * as one list, so the wire shape is a discriminated union rather than two
 * parallel arrays: the client renders in the order the server produced, and
 * cannot accidentally interleave them itself.
 */

/**
 * A row's stable identity, used for ordering ties and for the client's
 * selection state. Opaque to the client — it only ever compares it.
 */
export const PageHistoryRowIdSchema = z.string().openapi({ example: '66a1f2c3d4e5f60718293a4b' });

const rowBase = {
  id: PageHistoryRowIdSchema,
  /**
   * Position in the page-local ordering. `null` for rows below the tracking
   * boundary and for an untracked page — those are ordered by time instead, and
   * inventing a synthetic sequence for them would claim an ordering the data
   * does not have.
   */
  sequence: z.number().int().nullable(),
  occurredAt: z.string().datetime(),
  actor: PageUserSchema.nullable(),
};

export const PageHistoryContentRowSchema = z
  .object({
    ...rowBase,
    type: z.literal('content_revision'),
    revisionId: z.string(),
    savedBy: PageUserSchema.nullable().optional(),
    contributors: z.array(PageUserSchema).optional(),
    editVia: z.enum(['web', 'oauth', 'pat']).optional(),
    /** Present only while the row is still in the page's outbox — it has no durable revision yet. */
    pending: z.boolean().optional(),
  })
  .openapi('PageHistoryContentRow');

/** One side of a policy change as a reader sees it: `inheritedFrom` is `null` for the Page's own policy. */
export const PageHistoryAccessPolicySideSchema = z
  .object({
    inheritedFrom: PageAccessInheritedFromSchema.nullable(),
    bindings: z.array(PageAccessBindingSchema),
  })
  .openapi('PageHistoryAccessPolicySide');

export const PageHistoryAccessPolicyChangeSchema = z
  .object({
    before: PageHistoryAccessPolicySideSchema,
    after: PageHistoryAccessPolicySideSchema,
  })
  .openapi('PageHistoryAccessPolicyChange');

/**
 * Names for the principals the window's policy changes bind, resolved when the history is read. A Role or user
 * missing here is inactive or deleted. `everyoneRoleId` lets the reader label the implicit Role. Never an email.
 */
export const PageHistoryPrincipalNamesSchema = z
  .object({
    everyoneRoleId: z.string().nullable(),
    roleNames: BoundRoleNamesSchema,
    userNames: BoundUserNamesSchema,
  })
  .openapi('PageHistoryPrincipalNames');

export const PageHistoryEventRowSchema = z
  .object({
    ...rowBase,
    type: z.literal('page_event'),
    kind: z.enum(['page_created', 'page_renamed', 'visibility_changed', 'page_trashed', 'page_restored', 'draft_published', 'access_policy_changed']),
    /** Kind-specific detail. Its shape is fixed per kind by the server's own event schema. */
    payload: z.record(z.string(), z.unknown()),
    /** Groups rows produced by one command. Only ever rows of THIS page — never a lookup across pages. */
    operationId: z.string().nullable(),
    /** True when the owning operation moved a subtree. The client shows a badge; it never resolves the other pages. */
    subtree: z.boolean().optional(),
    pending: z.boolean().optional(),
    /**
     * `access_policy_changed` only, when the entry recorded its bindings: who held which level before and after. An
     * ancestor is named by a path the reader may read (`path: null` otherwise), never by its id, so the stored
     * `before` / `after` never reach the wire inside `payload`.
     */
    accessPolicyChange: PageHistoryAccessPolicyChangeSchema.optional(),
  })
  .openapi('PageHistoryEventRow');

export const PageHistoryEntrySchema = z.discriminatedUnion('type', [PageHistoryContentRowSchema, PageHistoryEventRowSchema]).openapi('PageHistoryEntry');

/**
 * Whether this page records metadata history, and from when.
 *
 * Discriminated so a client cannot read `trackingStartedAt` off a page that has
 * none: an untracked page has no boundary at all, and its rows are ordered
 * purely by time.
 */
export const PageHistoryTrackingSchema = z
  .discriminatedUnion('state', [z.object({ state: z.literal('ready'), trackingStartedAt: z.string().datetime() }), z.object({ state: z.literal('untracked') })])
  .openapi('PageHistoryTracking');

export const PageHistoryResponseSchema = z
  .object({
    entries: z.array(PageHistoryEntrySchema),
    /** Opaque continuation token. Absent when the timeline is exhausted. */
    nextCursor: z.string().nullable(),
    tracking: PageHistoryTrackingSchema,
    /** Present when an entry in `entries` carries an `accessPolicyChange`. */
    principalNames: PageHistoryPrincipalNamesSchema.optional(),
  })
  .openapi('PageHistoryResponse');

export const PageHistoryQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export const PageHistoryPageIdParamSchema = z.object({
  pageId: z
    .string()
    .regex(/^[0-9a-fA-F]{24}$/)
    .openapi({ param: { name: 'pageId', in: 'path' }, example: '66a1f2c3d4e5f60718293a4b' }),
});

export type PageHistoryAccessPolicySide = z.infer<typeof PageHistoryAccessPolicySideSchema>;
export type PageHistoryAccessPolicyChange = z.infer<typeof PageHistoryAccessPolicyChangeSchema>;
export type PageHistoryPrincipalNames = z.infer<typeof PageHistoryPrincipalNamesSchema>;
export type PageHistoryRowId = z.infer<typeof PageHistoryRowIdSchema>;
export type PageHistoryContentRow = z.infer<typeof PageHistoryContentRowSchema>;
export type PageHistoryEventRow = z.infer<typeof PageHistoryEventRowSchema>;
export type PageHistoryEntry = z.infer<typeof PageHistoryEntrySchema>;
export type PageHistoryTracking = z.infer<typeof PageHistoryTrackingSchema>;
export type PageHistoryResponse = z.infer<typeof PageHistoryResponseSchema>;
export type PageHistoryQuery = z.infer<typeof PageHistoryQuerySchema>;
