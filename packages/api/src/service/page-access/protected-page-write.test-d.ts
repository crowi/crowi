/**
 * The type surface of the protected Page write: the base is opaque, a generic content command cannot name
 * an epoch, a Yjs field or `grantedUsers`, a lifecycle owner gets its epoch from the base and nowhere
 * else, a command cannot be paired with a site key, and a stage attempt keeps its identity.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import type { PageContentWriteContext } from 'src/service/page-authorization-write';
import { PAGE_CONTENT_COMMAND_PROFILES, type PageContentCommandId } from './page-write-registry';
import * as gateway from './protected-page-write';
import {
  buildContentCommandSet,
  buildLifecycleOwnerCommandSet,
  type ContentCommandSet,
  commitProtectedPageUpdate,
  type LifecycleEpoch,
  type LifecycleOwnerCommandSet,
  type ProtectedPageWriteGateway,
  type ProtectedPageWriteValidation,
  type ProtectedWriteBaseEvidence,
  type RevisionAuthorizationStage,
  type RevisionStageAttemptIdentity,
  type RevisionStageBoundaryOutcome,
} from './protected-page-write';

declare const crowi: Crowi;
declare const id: Types.ObjectId;
declare const base: ProtectedWriteBaseEvidence;
declare const validation: Extract<ProtectedPageWriteValidation, { kind: 'ok' }>;
declare const write: (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => Promise<{ matchedCount: number }>;
declare const attempt: RevisionStageAttemptIdentity;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

// Case: rejects grantedUsers from phase one command profiles and leaves claim change to phase three

// @ts-expect-error a content command set cannot carry grantedUsers
export const withGrantedUsers: ContentCommandSet = { revision: id, contentType: 'markdown', grantedUsers: [id] };
// No phase one profile writes the field, and there is no claim-change command to name.
export type NoGrantedUsersInProfile = Expect<Equal<Extract<keyof (typeof PAGE_CONTENT_COMMAND_PROFILES)[PageContentCommandId], 'grantedUsers'>, never>>;
export type ProfileFields =
  | (typeof PAGE_CONTENT_COMMAND_PROFILES)[PageContentCommandId]['always'][number]
  | (typeof PAGE_CONTENT_COMMAND_PROFILES)[PageContentCommandId]['timestamped'][number];
export type NoGrantedUsersField = Expect<Equal<Extract<ProfileFields, 'grantedUsers'>, never>>;
// @ts-expect-error claim change is not a phase one command
export const claimChange: PageContentCommandId = 'claim-change';
// @ts-expect-error the claim-change command has no site key in phase one either
acquirePageWriteSite('service/page-access/claim-change.ts#claimChange');

// Case: exports no phase one Page insert primitive and leaves initial insert fencing to phase four

type ExportedNames = keyof typeof gateway;
export type NoInsertPrimitive = Expect<
  Equal<Extract<ExportedNames, `${string}nsert${string}` | `${string}reatePage${string}` | `${string}PageInsert${string}`>, never>
>;
export type NoInsertOnGateway = Expect<Equal<HasKey<ProtectedPageWriteGateway, 'insert' | 'createPage' | 'insertPage'>, false>>;

// Case: requires phase three reachable helpers to carry page evidence and forbids an evidence-free overload

// The gateway is a closed set of primitives; there is no reachable-revision helper that could take an id alone.
export type ClosedGateway = Expect<
  Equal<keyof ProtectedPageWriteGateway, 'begin' | 'revalidate' | 'predicate' | 'commit' | 'classifyBoundary' | 'assertArmComplete'>
>;
export type NoReachabilityHelper = Expect<
  Equal<Extract<ExportedNames, `${string}each${string}` | `${string}Reachab${string}` | `${string}findRevision${string}`>, never>
>;
// What a validated attempt hands to a later reachability clause is the Page evidence itself.
export type ValidationCarriesEvidence = Expect<Equal<(typeof validation)['pageEvidence'], PageVersionEvidence>>;
// And the opaque base it began from: the commit takes the lifecycle epoch from it.
export type ValidationCarriesBase = Expect<Equal<(typeof validation)['base'], ProtectedWriteBaseEvidence>>;

// Case: rejects generic lifecycle fields and arbitrary epoch values while allowing the fixed lifecycle-owner variant

// @ts-expect-error a generic content command cannot write the collab epoch
export const withEpoch: ContentCommandSet = { revision: id, contentType: 'markdown', collabLifecycleVersion: 3 };
// @ts-expect-error nor the Yjs state
export const withYjs: ContentCommandSet = { revision: id, contentType: 'markdown', yjsState: null };
// @ts-expect-error nor a history field
export const withHistory: ContentCommandSet = { revision: id, contentType: 'markdown', historyTransition: null };
// @ts-expect-error the epoch of a lifecycle owner is derived from the base, never passed
buildLifecycleOwnerCommandSet(base, { revisionId: id, contentType: 'markdown', collabLifecycleVersion: 5 });
export const owner: LifecycleOwnerCommandSet = buildLifecycleOwnerCommandSet(base, { revisionId: id, contentType: 'markdown' });
// The epoch is its own type: a number written by hand, or arithmetic on an epoch, is not one.
export type EpochIsBranded = Expect<Equal<LifecycleOwnerCommandSet['collabLifecycleVersion'], LifecycleEpoch>>;
// @ts-expect-error a literal is not an epoch
export const literalEpoch: LifecycleEpoch = 99;
// @ts-expect-error arithmetic on an epoch gives a plain number
export const bumpedEpoch: LifecycleEpoch = owner.collabLifecycleVersion + 1;
export const handWritten: LifecycleOwnerCommandSet = {
  revision: id,
  contentType: 'markdown',
  currentRevision: id,
  yjsState: null,
  yjsCheckpointAt: null,
  // @ts-expect-error a lifecycle-owner set written by hand with a plain number
  collabLifecycleVersion: 5,
};

// The commit input itself: a set that is not the builder's cannot be passed, whichever member of the command set union it is tried against.
type CommitInput = Parameters<typeof commitProtectedPageUpdate>[1];
export const validCommit: CommitInput = { validation, command: 'update-page', commandSet: owner, write };
export const copiedCommit: CommitInput = { validation, command: 'update-page', commandSet: { ...owner }, write };
export const forgedEpochCommit: CommitInput = {
  validation,
  command: 'update-page',
  // @ts-expect-error a copy of the lifecycle-owner set with an arbitrary epoch does not compile
  commandSet: { ...owner, collabLifecycleVersion: 99 },
  write,
};
export const bumpedEpochCommit: CommitInput = {
  validation,
  command: 'update-page',
  // @ts-expect-error an epoch plus one is a plain number
  commandSet: { ...owner, collabLifecycleVersion: owner.collabLifecycleVersion + 1 },
  write,
};
export const genericWithEpochCommit: CommitInput = {
  validation,
  command: 'push-revision',
  // @ts-expect-error a generic content set copied and given an epoch does not compile either
  commandSet: { ...buildContentCommandSet({ revisionId: id, contentType: 'markdown' }), collabLifecycleVersion: 99 },
  write,
};
export const genericWithYjsCommit: CommitInput = {
  validation,
  command: 'push-revision',
  // @ts-expect-error nor can it carry the Yjs reset
  commandSet: { ...buildContentCommandSet({ revisionId: id, contentType: 'markdown' }), yjsState: null },
  write,
};
export const generic: ContentCommandSet = buildContentCommandSet({ revisionId: id, contentType: 'markdown' });
// The opaque base cannot be written down; only the gateway produces one.
// @ts-expect-error an object literal is not a base
export const forged: ProtectedWriteBaseEvidence = { pageId: id };
// The generic builder takes no base and no epoch.
// @ts-expect-error no epoch on the generic builder
buildContentCommandSet({ revisionId: id, contentType: 'markdown', collabLifecycleVersion: 1 });
// A command cannot be paired with a site key, and only the two content commands exist.
// @ts-expect-error a site key is not a command
commitProtectedPageUpdate(crowi, { validation, command: 'service/page-history/transition.ts#enterTransition', commandSet: generic, write });
commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: owner, write });
// A code path that referenced a deleted symbol as a typed registry key does not compile.
// @ts-expect-error updateExtended was removed and is not a registered site
acquirePageWriteSite('models/page.ts#updateExtended');
// A stage attempt keeps the identities it was issued: they cannot be reassigned to reissue them.
// @ts-expect-error stageId is read-only
attempt.stageId = id;
// @ts-expect-error revisionId is read-only
attempt.revisionId = id;
export const stage: RevisionAuthorizationStage = { id, pageId: id, accessVectorDigest: 'digest' };

// Case: requires a future reachability clause to consume typed revision and currentRevision evidence without a bypass

type RevisionEvidence = PageVersionEvidence['raw']['revision'];
type CurrentRevisionEvidence = PageVersionEvidence['raw']['currentRevision'];
// Both pointers arrive as raw evidence: absent, null or a value, never a bare id.
export type RevisionEvidenceShape = Expect<Equal<RevisionEvidence, { present: false } | { present: true; value: Types.ObjectId | null }>>;
export type CurrentRevisionEvidenceShape = Expect<Equal<CurrentRevisionEvidence, { present: false } | { present: true; value: Types.ObjectId | null }>>;
export type OutcomeIsClosed = Expect<Equal<RevisionStageBoundaryOutcome['kind'], 'accepted' | 'not-applied' | 'lost' | 'recovery-required'>>;
// A bare revision id is not evidence, so it cannot stand in for it.
// @ts-expect-error an id is not raw evidence
export const bare: RevisionEvidence = id;

// Case: W-1/W-4 の opaque base と accessor、context variant、caller が作った epoch の型拒否

// The accessor answers read-only evidence for an opaque base; nothing else is a base.
export type AccessorReturnsEvidence = Expect<Equal<ReturnType<typeof gateway.getProtectedPageWriteBaseEvidence>, Readonly<PageVersionEvidence>>>;
// @ts-expect-error evidence is not a base
gateway.getProtectedPageWriteBaseEvidence({} as PageVersionEvidence);
// The maintenance begin hands out the same opaque base type; it takes no actor.
type MaintenanceBegun = Extract<Awaited<ReturnType<typeof gateway.beginMaintenancePageWrite>>, { kind: 'ok' }>;
export type MaintenanceBaseIsOpaque = Expect<Equal<MaintenanceBegun['base'], ProtectedWriteBaseEvidence>>;
export type MaintenanceBeginTakesNoActor = Expect<Equal<Parameters<typeof gateway.beginMaintenancePageWrite>, [Crowi, Types.ObjectId]>>;
// A content write names whose write it is: exactly the user, maintenance, creation-seed and creation-publication variants.
export type ContextVariants = Expect<Equal<PageContentWriteContext['kind'], 'user' | 'maintenance' | 'creation' | 'creation-publication'>>;
// @ts-expect-error no other variant exists
export const otherContext: PageContentWriteContext['kind'] = 'system';
// The maintenance rewrite builds its set from the base too: a caller-made epoch is refused for it as for any lifecycle owner.
export const maintenanceCommit: CommitInput = { validation, command: 'maintenance-rewrite', commandSet: owner, write };
export const maintenanceForgedEpoch: CommitInput = {
  validation,
  command: 'maintenance-rewrite',
  // @ts-expect-error an epoch written by the caller is a plain number
  commandSet: { ...owner, collabLifecycleVersion: 7 },
  write,
};
