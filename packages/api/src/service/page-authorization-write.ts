import { isDeepStrictEqual } from 'node:util';
import type { PageContentType, PageWriteRefusalDetails } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { ArtifactInternalError } from 'src/artifact/ingest';
import type Crowi from 'src/crowi';
import type { CreationReceiptScope } from 'src/models/access-components';
import { parseCreationReceipt } from 'src/models/access-components';
import { AuthorizationModelOperationalError, guarded, isObjectId } from 'src/models/authorization-model-support';
import { readRawPageRowForAuthorization } from 'src/models/page';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import type { RevisionDocument } from 'src/models/revision';
import { validatedStoredContentType } from 'src/service/page-body-write';
import { getActivationSnapshot } from './page-access/activation-snapshot';
import { readVerifiedBindings, resolveNearestAnchor } from './page-access/anchor-resolver';
import type { PageContentCommandId } from './page-access/page-write-registry';
import {
  beginProtectedPageWrite,
  buildContentCommandSet,
  buildCreationPublicationCommandSet,
  buildCreationSeedCommandSet,
  buildLifecycleOwnerCommandSet,
  type CreationPublicationIdentity,
  commitCreationPageSeed,
  commitCreationPublication,
  commitProtectedPageUpdate,
  getCreationPublicationIdentity,
  getProtectedPageWriteBaseEvidence,
  ProtectedPageWriteConflictError,
  type ProtectedWriteBaseEvidence,
  type ProtectedWritePageInput,
  type RevisionStageAttemptIdentity,
  revalidateCreationPageWrite,
  revalidateCreationPublicationWrite,
  revalidateMaintenancePageWrite,
  revalidateProtectedPageWrite,
  revisionStageDigest,
} from './page-access/protected-page-write';
import { requireRevisionReaderSnapshot, revisionReachabilityClause } from './page-access/revision-reachability';
import {
  classifyPageCasReadback,
  loadStagedCreationSeed,
  publishProtectedBaseRevisions,
  publishProtectedRevision,
  stageProtectedRevision,
} from './page-access/revision-staging';
import { isUserHomePagePath } from './page-access/user-home-access';
import type { AccessVector, AuthorizationPageSnapshot, AuthorizePageReadOptions, Decision } from './page-authorization';
import { AuthorizationUnstableError, getPageAuthorizationService } from './page-authorization';
import type { PageVersionEvidence } from './page-authorization-evaluator';
import { readActiveUserPrimary, readRequestAuthority } from './page-authorization-evaluator';
import { authorizePageRead } from './page-authorization-read';

/**
 * The mutation side of the authorization facade: the level each mutating entry point requires, the creation
 * scope, and the user write wrapper every Page content update goes through. Reads stay in
 * `page-authorization-read.ts`; this module adds no decision rule of its own — it passes a level and a context to
 * the same facade.
 */

/**
 * The legacy ACL freeze of the authority cutover, re-exported so every writer of a legacy ACL reaches it through the
 * write module; its rules live in `cutover-state.ts` alone.
 */
export { assertLegacyAuthorizationWritable, isAuthorizationFrozenError } from './page-access/cutover-state';

// ---------------------------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------------------------

/**
 * Decide `level` for an existing Page through the read adapter. Only a `read` decision applies the read-entry
 * evidence rules (the adapter adds them from the level); `comment`, `edit` and `manage` keep the decision they
 * had. A Page held by a transition is refused like a hidden one: a mutation never proceeds against a Page whose
 * authorization is mid-change.
 */
export async function authorizePageMutation(
  crowi: Crowi,
  page: AuthorizationPageSnapshot,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  opts?: AuthorizePageReadOptions,
): Promise<Decision> {
  const decision = await authorizePageRead(crowi, page, actorId, level, opts);
  return decision === 'pending' ? 'deny-hidden' : decision;
}

/**
 * Whether `actorId` may create a Page at `path`: `edit` on the place it would join. Legacy authority keeps its
 * answer (any active actor). Model authority resolves the parent scope (R-1) and decides `edit` on that policy's
 * verified bindings; a parent scope that cannot be resolved hides the creation rather than allowing it.
 */
export async function authorizeCreateScope(crowi: Crowi, path: string, actorId: Types.ObjectId): Promise<Decision> {
  return (await authorizeHierarchyCreateScope(crowi, path, actorId)).decision;
}

export type HierarchyCreateScopeDecision = { decision: Decision; scope: CreationReceiptScope | null };

const LEGACY_CREATION_SCOPE: CreationReceiptScope = Object.freeze({
  authority: 'legacy',
  anchorPageId: null,
  policyId: null,
  headRevision: null,
  authorizationEpoch: null,
  manifestDigest: null,
});

/**
 * The creation scope a hierarchy creation is accepted under, with the decision that accepted it: for model
 * authority the parent anchor (or the root) and its policy head, epoch and manifest digest, which the publication
 * compares against again; for legacy authority only the authority itself.
 */
export async function authorizeHierarchyCreateScope(crowi: Crowi, path: string, actorId: Types.ObjectId): Promise<HierarchyCreateScopeDecision> {
  const service = getPageAuthorizationService(crowi);
  if (readRequestAuthority(crowi).mode === 'legacy') {
    const resolved = await service.resolveAccessContext(actorId, { kind: 'query' });
    if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
    if (resolved.kind !== 'ok') return { decision: 'deny-hidden', scope: null };
    return { decision: await service.decideScope(null, resolved.context, 'edit'), scope: LEGACY_CREATION_SCOPE };
  }
  const parent = await resolveNearestAnchor(crowi, path);
  if (parent.kind !== 'ok') return { decision: 'deny-hidden', scope: null };
  const bindings = await readVerifiedBindings(crowi, parent.anchor.policy);
  if (!bindings) return { decision: 'deny-hidden', scope: null };
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [] });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind !== 'ok') return { decision: 'deny-hidden', scope: null };
  const decision = (await isOwnUserPageCreation(crowi, path, actorId)) ? 'allow' : await service.decidePolicyLevel(bindings, resolved.context, 'edit');
  return {
    decision,
    scope: Object.freeze({
      authority: 'model',
      anchorPageId: parent.anchor.anchorPageId,
      policyId: parent.anchor.policy._id,
      headRevision: parent.anchor.policy.headRevision,
      authorizationEpoch: parent.anchor.policy.authorizationEpoch,
      manifestDigest: parent.anchor.manifestDigest,
    }),
  };
}

/**
 * Every active user may create their own user page, whatever the parent scope says: exactly `/user/<their username>`,
 * and only while no Page is stored there.
 */
export async function isOwnUserPageCreation(crowi: Crowi, path: string, actorId: Types.ObjectId): Promise<boolean> {
  if (!isUserHomePagePath(path)) return false;
  if (!(await readActiveUserPrimary(crowi, actorId))) return false;
  const user = await crowi.model('User').findById(actorId).select('username').read('primary').lean<{ username?: string } | null>().exec();
  if (!user?.username || path !== `/user/${user.username}`) return false;
  return (await crowi.model('Page').collection.findOne({ path }, { projection: { _id: 1 }, readPreference: 'primary' })) === null;
}

/** Whether two creation scopes name the same authority and, for model authority, the same anchor, policy, head, epoch and manifest. */
export function sameCreationScope(a: CreationReceiptScope, b: CreationReceiptScope): boolean {
  const sameId = (x: Types.ObjectId | null, y: Types.ObjectId | null) => (x === null || y === null ? x === y : x.equals(y));
  return (
    a.authority === b.authority &&
    sameId(a.anchorPageId, b.anchorPageId) &&
    sameId(a.policyId, b.policyId) &&
    a.headRevision === b.headRevision &&
    a.authorizationEpoch === b.authorizationEpoch &&
    a.manifestDigest === b.manifestDigest
  );
}

// ---------------------------------------------------------------------------------------------
// Write contexts
// ---------------------------------------------------------------------------------------------

/** Where a new Page's creation is authorized from: an actor (re-checked at the seed) or a trusted system path. */
export type PageCreationAuthority =
  | Readonly<{ kind: 'user'; actorId: Types.ObjectId }>
  | Readonly<{
      kind: 'system';
      source: SystemPageCreationSource;
      /** A user's home Page names the activation it belongs to; a hierarchy creation is bound to it and re-checks it at publication. */
      activation?: Readonly<{ activationId: Types.ObjectId; userId: Types.ObjectId }>;
    }>;

/**
 * The system paths that create Pages with no user decision behind them: a user's home Page on activation or
 * registration, and the redirect stub a move leaves. An HTTP handler creates as the requesting user and never
 * names one of these (the source gate keeps it out of `hono/`).
 */
export type SystemPageCreationSource = 'user-home-page' | 'registration' | 'redirect-stub';

export const userPageCreation = (actorId: Types.ObjectId): PageCreationAuthority => Object.freeze({ kind: 'user', actorId });
export const systemPageCreation = (
  source: SystemPageCreationSource,
  activation?: { activationId: Types.ObjectId; userId: Types.ObjectId },
): PageCreationAuthority =>
  Object.freeze(activation ? { kind: 'system' as const, source, activation: Object.freeze({ ...activation }) } : { kind: 'system' as const, source });

/** A user's content write, opened by `withPageWriteAuthorization`. */
export type UserPageContentWrite = Readonly<{
  kind: 'user';
  actorId: Types.ObjectId;
  level: PagePermissionLevel;
  page: ProtectedWritePageInput;
  expectedVector: AccessVector;
  base: ProtectedWriteBaseEvidence;
  /** The kind the new Revision is written as. */
  contentType: PageContentType;
  /** The kind of the base Revision, or null when the Page has no content pointer yet. */
  baseContentType: PageContentType | null;
}>;

/** A system rewrite of an existing Page: a migration or a URL replacement. */
export type MaintenancePageContentWrite = Readonly<{
  kind: 'maintenance';
  /** Who the new Revision is attributed to; null attributes it to no one. */
  actorId: Types.ObjectId | null;
  page: ProtectedWritePageInput;
  base: ProtectedWriteBaseEvidence;
  contentType: PageContentType;
  baseContentType: PageContentType | null;
}>;

/** The seed of a Page that was just inserted. */
export type CreationPageContentWrite = Readonly<{
  kind: 'creation';
  authority: PageCreationAuthority;
  actorId: Types.ObjectId | null;
  path: string;
  base: ProtectedWriteBaseEvidence;
  contentType: PageContentType;
}>;

/**
 * The publication of a creation held at its internal path (C-2(e)): its seed was staged before the Page was inserted,
 * so this context names no new Revision; it carries the pointer the publication writes and the C-2a re-check that
 * runs immediately before the write.
 */
export type CreationPublicationContentWrite = Readonly<{
  kind: 'creation-publication';
  actorId: Types.ObjectId | null;
  base: ProtectedWriteBaseEvidence;
  contentType: PageContentType;
  pointer: Readonly<{ effectiveAccessPolicyId: Types.ObjectId | null; authorizationPath: string | null }>;
  reauthorize: () => Promise<boolean>;
  /** The `updatedAt` the publication writes; the time of the write when absent. */
  updatedAt?: Date;
}>;

/** The only way to name a content pointer write: the context says whose write it is and what it was derived from. */
export type PageContentWriteContext = UserPageContentWrite | MaintenancePageContentWrite | CreationPageContentWrite | CreationPublicationContentWrite;

const issuedContexts = new WeakSet<object>();

function issue<T extends PageContentWriteContext>(context: T): T {
  const frozen = Object.freeze(context);
  issuedContexts.add(frozen);
  return frozen;
}

/** Whether a value is a context this module issued; a context written by hand never is. */
export function isIssuedPageContentWriteContext(value: unknown): value is PageContentWriteContext {
  return typeof value === 'object' && value !== null && issuedContexts.has(value);
}

export function issueMaintenancePageContentWrite(input: Omit<MaintenancePageContentWrite, 'kind'>): MaintenancePageContentWrite {
  return issue({ kind: 'maintenance', ...input });
}

export function issueCreationPageContentWrite(input: Omit<CreationPageContentWrite, 'kind'>): CreationPageContentWrite {
  return issue({ kind: 'creation', ...input });
}

/** The only issuer of a publication context; its base must be a publication base. */
export function issueCreationPublicationContentWrite(input: Omit<CreationPublicationContentWrite, 'kind'>): CreationPublicationContentWrite {
  getCreationPublicationIdentity(input.base);
  return issue({ kind: 'creation-publication', ...input });
}

// ---------------------------------------------------------------------------------------------
// Content types
// ---------------------------------------------------------------------------------------------

/**
 * The kind of the Revision the base points at, read from the primary by the base's own pointer and under the
 * base's reachability — never by re-reading the Page. A Page with no pointer is Markdown until its first write
 * settles it; a pointer whose Revision is missing, belongs elsewhere or is unreachable is a broken invariant and
 * refuses the write rather than falling back to Markdown.
 */
export async function loadBaseRevisionContentType(crowi: Crowi, input: { pageId: Types.ObjectId; base: ProtectedWriteBaseEvidence }): Promise<PageContentType> {
  const evidence = getProtectedPageWriteBaseEvidence(input.base);
  if (!evidence.pageId.equals(input.pageId)) throw new ArtifactInternalError('loadBaseRevisionContentType: base of another page');
  if (evidence.revision === null) return 'markdown';
  requireRevisionReaderSnapshot(crowi);
  const Revision = crowi.model('Revision');
  const row = (await guarded('revision', () =>
    Revision.collection.findOne(
      { $and: [{ _id: evidence.revision, page: evidence.pageId }, revisionReachabilityClause(evidence)] },
      { projection: { _id: 1, page: 1, contentType: 1, authorizationStage: 1 }, readPreference: 'primary' },
    ),
  )) as { _id: unknown; page: unknown; contentType?: unknown } | null;
  if (!row || !isObjectId(row.page) || !row.page.equals(evidence.pageId)) {
    throw new ArtifactInternalError(`loadBaseRevisionContentType: base Revision of page ${evidence.pageId} is not readable`);
  }
  if (row.contentType !== undefined && typeof row.contentType !== 'string') {
    throw new ArtifactInternalError(`loadBaseRevisionContentType: Revision ${String(row._id)} has an unrecognized contentType`);
  }
  return validatedStoredContentType(row.contentType as string | undefined, `loadBaseRevisionContentType: Revision ${String(row._id)}`);
}

/** Validate an explicit `X-Crowi-Page-Content-Type` value: exact lowercase only. */
function readDeclaredContentType(value: string): PageContentType | null {
  return value === 'markdown' || value === 'artifact' ? value : null;
}

// ---------------------------------------------------------------------------------------------
// The user write wrapper
// ---------------------------------------------------------------------------------------------

export interface PageWriteAuthorizationInput {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  level: PagePermissionLevel;
  /** The client's optimistic lock, compared with the base the attempt began from. */
  revisionId?: Types.ObjectId;
  /** The raw content-type declaration header, when the request carried one. */
  contentTypeHeader?: string;
}

/** What the attempt hands its body: the base snapshot and the resolved kind, and a way to open the write. */
export interface PageWriteAttempt {
  readonly page: ProtectedWritePageInput;
  readonly evidence: Readonly<PageVersionEvidence>;
  readonly contentType: PageContentType;
  readonly baseContentType: PageContentType | null;
  /**
   * The context the content write runs under. A Page with a settled kind accepts only that kind; a Page with no
   * pointer yet accepts the first kind it is given.
   */
  contextFor(contentType: PageContentType): UserPageContentWrite;
}

export type PageWriteAuthorizationOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'not-found' }
  | { kind: 'denied'; decision: Exclude<Decision, 'allow'>; refusal?: PageWriteRefusalDetails }
  /** The client's `revision_id` is not the base the attempt began from. */
  | { kind: 'revision-conflict' }
  /** AI-D01: the declaration header is not a known kind. */
  | { kind: 'content-type-invalid' }
  /** AI-D02: the declared (or requested) kind is not the Page's settled kind. */
  | { kind: 'content-type-conflict' }
  /** The Page moved after the attempt began and the base-pinned write lost. Retrying from a fresh read is safe. */
  | { kind: 'write-conflict' };

/** Thrown out of an attempt's body when the requested kind cannot be written over the Page's settled kind. */
export class PageWriteContentTypeConflictError extends Error {
  constructor() {
    super('page content type conflict');
    this.name = 'PageWriteContentTypeConflictError';
  }
}

/**
 * Open one user content write and run `fn` inside it. The Page is read once (`beginProtectedPageWrite`), and
 * everything the attempt does is derived from that snapshot: the client's optimistic lock is compared with its
 * pointer before anything else is prepared, the kind comes from the Revision that pointer names, and the content
 * write `fn` performs is pinned to it. A Page the handler read earlier, or a Page read again later, never becomes
 * the base. The order of the refusals is fixed: not found / denied, then a stale `revision_id` (409), then an
 * invalid declaration (AI-D01), then a kind conflict (AI-D02).
 */
export async function withPageWriteAuthorization<T>(
  crowi: Crowi,
  input: PageWriteAuthorizationInput,
  fn: (attempt: PageWriteAttempt) => Promise<T>,
): Promise<PageWriteAuthorizationOutcome<T>> {
  const begun = await beginProtectedPageWrite(crowi, { pageId: input.pageId, actorId: input.actorId, requiredLevel: input.level, diagnoseRefusal: true });
  if (begun.kind === 'not-found') return { kind: 'not-found' };
  if (begun.kind === 'denied')
    return begun.refusal ? { kind: 'denied', decision: begun.decision, refusal: begun.refusal } : { kind: 'denied', decision: begun.decision };

  const evidence = getProtectedPageWriteBaseEvidence(begun.base);
  if (input.revisionId !== undefined && (evidence.revision === null || !evidence.revision.equals(input.revisionId))) return { kind: 'revision-conflict' };

  let declared: PageContentType | null = null;
  if (input.contentTypeHeader !== undefined) {
    declared = readDeclaredContentType(input.contentTypeHeader);
    if (declared === null) return { kind: 'content-type-invalid' };
  }
  const pointerless = evidence.revision === null;
  const baseContentType = pointerless ? null : await loadBaseRevisionContentType(crowi, { pageId: input.pageId, base: begun.base });
  if (declared !== null && baseContentType !== null && declared !== baseContentType) return { kind: 'content-type-conflict' };
  const contentType = declared ?? baseContentType ?? 'markdown';

  const attempt: PageWriteAttempt = Object.freeze({
    page: begun.page,
    evidence,
    contentType,
    baseContentType,
    contextFor(requested: PageContentType): UserPageContentWrite {
      if (baseContentType !== null && requested !== baseContentType) throw new PageWriteContentTypeConflictError();
      return issue({
        kind: 'user',
        actorId: input.actorId,
        level: input.level,
        page: begun.page,
        expectedVector: begun.expectedVector,
        base: begun.base,
        contentType: requested,
        baseContentType,
      });
    },
  });

  try {
    return { kind: 'ok', value: await fn(attempt) };
  } catch (err) {
    if (err instanceof ProtectedPageWriteConflictError) return { kind: 'write-conflict' };
    if (err instanceof PageWriteContentTypeConflictError) return { kind: 'content-type-conflict' };
    if (err instanceof ProtectedPageWriteDeniedError)
      return err.refusal ? { kind: 'denied', decision: err.decision, refusal: err.refusal } : { kind: 'denied', decision: err.decision };
    throw err;
  }
}

/** The final re-check of a write refused the actor; the attempt wrote nothing to the Page. */
export class ProtectedPageWriteDeniedError extends Error {
  readonly decision: Exclude<Decision, 'allow'>;
  readonly refusal?: PageWriteRefusalDetails;

  constructor(decision: Exclude<Decision, 'allow'>, refusal?: PageWriteRefusalDetails) {
    super('page write denied');
    this.name = 'ProtectedPageWriteDeniedError';
    this.decision = decision;
    if (refusal) this.refusal = refusal;
  }
}

// ---------------------------------------------------------------------------------------------
// The content pointer write
// ---------------------------------------------------------------------------------------------

/** A command's own terminal write, handed in by the command so this module never holds the Page model. */
export type TerminalPageWrite = (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => Promise<{ matchedCount: number }>;

/** The write could not be judged from the primary; nothing was compensated and the Page keeps whatever it has. */
export class PageWriteIndeterminateError extends Error {
  readonly code = 'page-write-indeterminate';

  constructor() {
    super('page write outcome could not be determined');
    this.name = 'PageWriteIndeterminateError';
  }
}

// One stage identity per attempt. The opaque base is created once per begin, so it is the attempt: a resend of the
// same attempt finds its identity again instead of minting a new stage id, and a second candidate under the same
// attempt is refused rather than given an identity of its own.
const stageIdentities = new WeakMap<ProtectedWriteBaseEvidence, RevisionStageAttemptIdentity>();

function stageIdentityOf(base: ProtectedWriteBaseEvidence, revisionId: Types.ObjectId): RevisionStageAttemptIdentity {
  const existing = stageIdentities.get(base);
  if (existing) {
    if (!existing.revisionId.equals(revisionId)) throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    return existing;
  }
  const identity: RevisionStageAttemptIdentity = Object.freeze({ stageId: new Types.ObjectId(), revisionId });
  stageIdentities.set(base, identity);
  return identity;
}

export interface ContentPointerWriteInput {
  context: PageContentWriteContext;
  /** The prepared candidate Revision. Its id is the attempt's revision id. */
  revision: RevisionDocument;
  /** The content command a user or maintenance write commits as; a creation always writes its seed. */
  command?: PageContentCommandId;
  /** Keep `lastUpdateUser` / `updatedAt` (a maintenance rewrite always keeps them). */
  preserveTimestamps?: boolean;
  write: TerminalPageWrite;
}

export interface CommittedContentPointerWrite {
  readonly pageId: Types.ObjectId;
  readonly revision: RevisionDocument;
  /** Exactly the `$set` the accepted write sent. */
  readonly commandSet: Readonly<Record<string, unknown>>;
  readonly base: ProtectedWriteBaseEvidence;
  /** The collab epoch of the base: the lineage the write superseded. */
  readonly previousEpoch: number;
}

/**
 * Persist the candidate and move the Page pointer to it, as one protected attempt. Under the `revision-staging`
 * arm the base's own Revisions are published first, the candidate is inserted staged, the Page is moved with the
 * base-pinned compare-and-set, and the candidate is published; with the arm off the candidate is saved committed
 * and the same compare-and-set runs. Every boundary that lost its answer is judged from the primary. A loser's
 * staged candidate stays invisible and is never deleted here. A stage-less one is history for every reader, so an
 * update that is known not to have been applied takes its own back.
 */
export async function commitContentPointerWrite(crowi: Crowi, input: ContentPointerWriteInput): Promise<CommittedContentPointerWrite> {
  const { context, revision } = input;
  if (!isIssuedPageContentWriteContext(context)) throw new ProtectedPageWriteDeniedError('deny-hidden');
  if (context.kind === 'creation-publication') return commitCreationPublicationPointer(crowi, context, input);
  const evidence = getProtectedPageWriteBaseEvidence(context.base);
  const pageId = evidence.pageId;
  if (!revision.page || !revision.page.equals(pageId)) throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });

  const staging = getActivationSnapshot(crowi).arms['revision-staging'];
  const identity = stageIdentityOf(context.base, revision._id);
  // A Revision sent again was saved by an earlier write, and may be the page's already.
  const discardable = !staging && context.kind !== 'creation' && revision.isNew;
  const discardCandidate = async (): Promise<void> => {
    if (!discardable) return;
    try {
      await revision.deleteOne();
      revision.isNew = true;
    } catch {
      // It stays as an entry of its own; the refusal is what the caller needs to hear.
    }
  };

  // 1. Persist the candidate.
  if (staging) {
    if (context.kind !== 'creation') {
      const published = await publishProtectedBaseRevisions(crowi, { pageId, pointers: [evidence.revision, evidence.currentRevision] });
      if (published.kind === 'recovery-required') throw new PageWriteIndeterminateError();
      if (published.kind !== 'accepted') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    }
    const digest = revisionStageDigest(context.base, context.kind === 'user' ? context.expectedVector : null);
    const staged = await stageProtectedRevision(crowi, { revision, identity, pageId, accessVectorDigest: digest });
    if (staged.kind === 'recovery-required') throw new PageWriteIndeterminateError();
    if (staged.kind !== 'accepted') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
  } else {
    try {
      await revision.save();
    } catch {
      throw new AuthorizationModelOperationalError('revision');
    }
  }

  // 2. Re-check, then move the Page pointer with the base-pinned compare-and-set.
  const contentType = (revision.contentType ?? context.contentType) as PageContentType;
  const actorId = context.actorId;
  const updatedAt = new Date();
  let commandSet: Readonly<Record<string, unknown>>;
  let target: { revision: Types.ObjectId; currentRevision: Types.ObjectId | null; collabLifecycleVersion: number | null };
  let commit: () => Promise<void>;
  if (context.kind === 'creation') {
    const validation = await revalidateCreationPageWrite(crowi, {
      base: context.base,
      reauthorize: async () => context.authority.kind === 'system' || (await authorizeCreateScope(crowi, context.path, context.authority.actorId)) === 'allow',
    });
    if (validation.kind === 'denied') throw new ProtectedPageWriteDeniedError('deny-hidden');
    if (validation.kind === 'conflict') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    const seed = buildCreationSeedCommandSet(context.base, { revisionId: revision._id, contentType, actorId, updatedAt });
    commandSet = seed;
    target = { revision: revision._id, currentRevision: null, collabLifecycleVersion: null };
    commit = () => commitCreationPageSeed(crowi, { validation, commandSet: seed, write: input.write });
  } else {
    const command: PageContentCommandId = input.command ?? (context.kind === 'user' ? 'push-revision' : 'update-page');
    const preserve = context.kind === 'maintenance' || input.preserveTimestamps === true;
    const validation =
      context.kind === 'user'
        ? await revalidateProtectedPageWrite(crowi, {
            pageId,
            actorId: context.actorId,
            requiredLevel: context.level,
            expectedVector: context.expectedVector,
            base: context.base,
            diagnoseRefusal: true,
          })
        : await revalidateMaintenancePageWrite(crowi, context.base);
    if (validation.kind !== 'ok') await discardCandidate();
    if (validation.kind === 'denied') throw new ProtectedPageWriteDeniedError(validation.decision, validation.refusal);
    if (validation.kind === 'conflict') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    const fields = { revisionId: revision._id, contentType, ...(preserve ? {} : { actorId, updatedAt }) };
    const set = command === 'push-revision' ? buildContentCommandSet(fields) : buildLifecycleOwnerCommandSet(context.base, fields);
    commandSet = set;
    target = {
      revision: revision._id,
      currentRevision: set.currentRevision ?? null,
      collabLifecycleVersion: typeof set.collabLifecycleVersion === 'number' ? set.collabLifecycleVersion : null,
    };
    commit = () => commitProtectedPageUpdate(crowi, { validation, command, commandSet: set, write: input.write });
  }

  try {
    await commit();
  } catch (err) {
    if (!(err instanceof AuthorizationModelOperationalError)) {
      await discardCandidate();
      throw err;
    }
    // The compare-and-set lost its answer: judge it from the primary, never from the throw.
    const outcome = await classifyPageCasReadback(crowi, {
      pageId,
      base: { revision: evidence.revision, currentRevision: evidence.currentRevision, collabLifecycleVersion: evidence.collabLifecycleVersion },
      target,
      candidate: staging ? { revisionId: revision._id, stageId: identity.stageId } : null,
    });
    if (outcome.kind === 'not-applied' || outcome.kind === 'lost') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    if (outcome.kind === 'recovery-required') throw new PageWriteIndeterminateError();
  }

  // 3. Publish the accepted candidate. A publish that loses its answer leaves a canonical staged row, which every
  // reader already treats as reachable; the sweep publishes it later.
  if (staging) await publishProtectedRevision(crowi, { revisionId: revision._id, pageId, stageId: identity.stageId });

  return Object.freeze({ pageId, revision, commandSet, base: context.base, previousEpoch: evidence.collabLifecycleVersion });
}

// ---------------------------------------------------------------------------------------------
// The publication of a creation
// ---------------------------------------------------------------------------------------------

/** Where a publication whose answer was lost stands, from the primary: the receipt and the pointer are judged together. */
async function classifyCreationPublicationReadback(
  crowi: Crowi,
  identity: CreationPublicationIdentity,
): Promise<'accepted' | 'not-applied' | 'lost' | 'unknown'> {
  let row: Record<string, unknown> | null;
  try {
    row = (await readRawPageRowForAuthorization(crowi, identity.pageId)) as Record<string, unknown> | null;
  } catch {
    return 'unknown';
  }
  if (!row) return 'unknown';
  const receipt = parseCreationReceipt(row);
  if (receipt === 'malformed' || receipt === null || !receipt.creationId.equals(identity.creationId)) return 'unknown';
  // A receipt whose seed or import step is not the captured one says nothing about this write.
  const owner = identity.receipt.importOwner;
  if (owner && (!receipt.seedRevisionId.equals(identity.seedRevisionId) || !isDeepStrictEqual(receipt.importOwner, owner))) return 'unknown';
  if (receipt.state === 'published') {
    const outcome = await classifyPageCasReadback(crowi, {
      pageId: identity.pageId,
      base: { revision: null, currentRevision: null, collabLifecycleVersion: 0 },
      target: { revision: identity.seedRevisionId, currentRevision: null, collabLifecycleVersion: null },
      candidate: { revisionId: identity.seedRevisionId, stageId: identity.seedStageId },
    });
    return outcome.kind === 'accepted' ? 'accepted' : 'unknown';
  }
  if (receipt.state === 'prepared' && row.accessGeneration === identity.generation && (row.revision === undefined || row.revision === null))
    return 'not-applied';
  return 'lost';
}

/**
 * C-2(e): publish a creation. The seed is the one staged before the insert under the receipt's fixed ids — it is
 * never staged again here, and a stage that is not this creation's own refuses the publish. Then the C-2a re-check,
 * the one exact compare-and-set, the readback of a lost answer from the primary, and the publish of the seed.
 */
async function commitCreationPublicationPointer(
  crowi: Crowi,
  context: CreationPublicationContentWrite,
  input: ContentPointerWriteInput,
): Promise<CommittedContentPointerWrite> {
  const identity = getCreationPublicationIdentity(context.base);
  const revision = input.revision;
  const pageId = identity.pageId;
  if (!revision._id.equals(identity.seedRevisionId) || !revision.page || !revision.page.equals(pageId)) {
    throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
  }
  if (!getActivationSnapshot(crowi).arms['revision-staging']) throw new ProtectedPageWriteDeniedError('deny-hidden');

  const staged = await loadStagedCreationSeed(crowi, { revisionId: identity.seedRevisionId, pageId, stageId: identity.seedStageId });
  if (staged.kind === 'unreadable') throw new PageWriteIndeterminateError();
  if (staged.kind !== 'ok') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });

  const validation = await revalidateCreationPublicationWrite(crowi, { base: context.base, reauthorize: context.reauthorize });
  if (validation.kind === 'denied') throw new ProtectedPageWriteDeniedError('deny-hidden');
  if (validation.kind === 'conflict') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
  const commandSet = buildCreationPublicationCommandSet(context.base, {
    pointer: context.pointer,
    actorId: context.actorId,
    updatedAt: context.updatedAt ?? new Date(),
  });

  try {
    await commitCreationPublication(crowi, { validation, commandSet, write: input.write });
  } catch (err) {
    if (!(err instanceof AuthorizationModelOperationalError)) throw err;
    const outcome = await classifyCreationPublicationReadback(crowi, identity);
    if (outcome === 'not-applied' || outcome === 'lost') throw new ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    if (outcome === 'unknown') throw new PageWriteIndeterminateError();
  }

  await publishProtectedRevision(crowi, { revisionId: identity.seedRevisionId, pageId, stageId: identity.seedStageId });
  return Object.freeze({
    pageId,
    revision,
    commandSet,
    base: context.base,
    previousEpoch: getProtectedPageWriteBaseEvidence(context.base).collabLifecycleVersion,
  });
}
