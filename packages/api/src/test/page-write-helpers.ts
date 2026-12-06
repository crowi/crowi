/**
 * Test support for the protected content writers. Production code writes a Page's content only under a context
 * that says whose write it is (`withPageWriteAuthorization`, a maintenance base, a creation seed); these helpers
 * open that context for fixtures that only need "a Page with this body", so a test exercising something else does
 * not re-implement the protocol.
 */
import type { Types } from 'mongoose';
import type { ActivationArm } from 'src/service/page-access/model-authority-readiness';
import { ARM_ORDER } from 'src/service/page-access/model-authority-readiness';
import { enableActivationArm } from 'src/models/authorization-activation-state';
import { PageContentTypeConflictError, type PageDocument } from 'src/models/page';
import type { RevisionDocument } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import { beginCreationPageWrite } from 'src/service/page-access/protected-page-write';
import { loadRawPageVersionEvidence } from 'src/service/page-authorization-evaluator';
import {
  issueCreationPageContentWrite,
  type PageCreationAuthority,
  type PageWriteAuthorizationOutcome,
  systemPageCreation,
  userPageCreation,
  withPageWriteAuthorization,
} from 'src/service/page-authorization-write';
import mongoose from 'mongoose';
import { crowi } from './setup';

type UserRef = { _id: Types.ObjectId } | Types.ObjectId | null | undefined;

const idOf = (user: UserRef): Types.ObjectId | null => {
  if (!user) return null;
  return ((user as { _id?: Types.ObjectId })._id ?? user) as Types.ObjectId;
};

/** The creation authority a fixture creates under: the user itself, or the system path when there is no user. */
export function creationFor(user: UserRef): PageCreationAuthority {
  const id = idOf(user);
  return id ? userPageCreation(id) : systemPageCreation('user-home-page');
}

/** A write the helper could not complete, named by its closed outcome. */
export class PageWriteForTestError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(`page write for test did not complete: ${kind}`);
    this.name = 'PageWriteForTestError';
    this.kind = kind;
  }
}

const unwrap = <T>(outcome: PageWriteAuthorizationOutcome<T>, pageId: Types.ObjectId): T => {
  // A kind conflict surfaces as the model's own error, as a direct model call reported it.
  if (outcome.kind === 'content-type-conflict') throw new PageContentTypeConflictError(pageId);
  if (outcome.kind !== 'ok') throw new PageWriteForTestError(outcome.kind);
  return outcome.value;
};

const pageIdOf = (page: { _id: Types.ObjectId } | Types.ObjectId): Types.ObjectId => ((page as { _id?: Types.ObjectId })._id ?? page) as Types.ObjectId;

/** `Page.updatePage` as `user` would reach it over HTTP: one edit attempt, the kind settled by the Page's base. */
export async function updatePageForTest(
  page: { _id: Types.ObjectId } | Types.ObjectId,
  body: string,
  user: UserDocument | { _id: Types.ObjectId },
  options: { contentType?: 'markdown' | 'artifact'; editVia?: string; preserveTimestamps?: boolean; revisionId?: Types.ObjectId } = {},
): Promise<PageDocument> {
  const Page = crowi.model('Page');
  const pageId = pageIdOf(page);
  return unwrap(
    await withPageWriteAuthorization(crowi, { pageId, actorId: user._id, level: 'edit', revisionId: options.revisionId }, (attempt) =>
      Page.updatePage(attempt.contextFor(options.contentType ?? attempt.contentType), body, user as UserDocument, {
        editVia: options.editVia,
        preserveTimestamps: options.preserveTimestamps,
      }),
    ),
    pageId,
  );
}

/**
 * `Page.pushRevision` for a fixture: the seed of a Page that has no content pointer yet (its identity read back
 * from the stored row), otherwise a user's direct push under an edit attempt. Returns the Page with `revision` set
 * to the pushed Revision, as the old static did.
 */
export async function pushRevisionForTest(
  page: { _id: Types.ObjectId } | Types.ObjectId,
  revision: RevisionDocument,
  user: UserRef,
  options: { command?: 'push-revision' | 'update-page'; preserveTimestamps?: boolean; withoutArtifactProof?: boolean } = {},
): Promise<PageDocument> {
  const Page = crowi.model('Page');
  const pageId = pageIdOf(page);
  const evidence = await loadRawPageVersionEvidence(crowi, pageId);
  if (!evidence) throw new PageWriteForTestError('not-found');
  const contentType = revision.contentType ?? 'markdown';
  // A fixture that only needs "a Page with this artifact body" stands in for the handler's pre-write proof.
  const { withoutArtifactProof, ...writeOptions } = options;
  const pushOptions =
    contentType === 'artifact' && !withoutArtifactProof ? { ...writeOptions, artifactPreWrite: { ok: true as const, body: revision.body } } : writeOptions;

  if (evidence.revision === null) {
    const begun = await beginCreationPageWrite(crowi, {
      pageId,
      path: evidence.path,
      creator: evidence.creator,
      status: evidence.status,
      grant: evidence.grant,
      grantedUsers: evidence.grantedUsers,
      redirectTo: evidence.redirectTo,
      collabLifecycleVersion: evidence.collabLifecycleVersion,
    });
    if (begun.kind !== 'ok') throw new PageWriteForTestError('creation-conflict');
    const context = issueCreationPageContentWrite({ authority: creationFor(user), actorId: idOf(user), path: evidence.path, base: begun.base, contentType });
    await Page.pushRevision(context, revision, pushOptions);
  } else {
    const actorId = idOf(user);
    if (!actorId) throw new PageWriteForTestError('no-actor');
    unwrap(
      await withPageWriteAuthorization(crowi, { pageId, actorId, level: 'edit' }, (attempt) =>
        Page.pushRevision(attempt.contextFor(contentType), revision, pushOptions),
      ),
      pageId,
    );
  }
  const written = (await Page.findById(pageId)) as PageDocument;
  written.revision = revision as unknown as Types.ObjectId;
  return written;
}

/** Switch the activation arms on up to and including `upTo` (in order), and reload this process's boot snapshot. */
export async function enableArmsForTest(upTo: ActivationArm): Promise<void> {
  for (const arm of ARM_ORDER) {
    await enableActivationArm(crowi, arm);
    if (arm === upTo) break;
  }
  await loadActivationSnapshot(crowi);
}

/** Back to every arm off, as the shipped state is. */
export async function resetArmsForTest(): Promise<void> {
  await mongoose.connection.collection('authorizationactivationstates').deleteMany({});
  await loadActivationSnapshot(crowi);
}
