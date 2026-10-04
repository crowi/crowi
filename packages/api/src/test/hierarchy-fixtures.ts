/**
 * Test support for the path operations under the activation arm (RFC-0026 row 8b): Pages with a real content
 * Revision (optionally under a policy), the arm and the authority switched on for one case, and the command entrance
 * driven with a dispatcher whose invalidation port accepts, so an operation can finish inside the request.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import type { PageDocument } from 'src/models/page';
import type { UserDocument } from 'src/models/user';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { executeHierarchyCommand, type HierarchyCommandOutcome, type HierarchyCommandRequest } from 'src/service/page-access/hierarchy-operations';
import { buildMovePlan, type MovePlan, type MovePlanRequest } from 'src/service/page-access/move-preview';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { collectionOf } from './authorization-fixtures';
import { enableArmsForTest, pushRevisionForTest, resetArmsForTest } from './page-write-helpers';
import { crowi } from './setup';

let sequence = 0;

/** A fresh Idempotency-Key. */
export const hierarchyKey = (): string => `hier-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(6, '0')}`;

/** A Page with a seeded content Revision (history tracked), created while the arm is off. `head` sets its pointer raw. */
export async function readyPage(
  path: string,
  user: { _id: Types.ObjectId },
  options: { head?: PolicySnapshotHead | null; grant?: number; grantedUsers?: Types.ObjectId[]; status?: string } = {},
): Promise<PageDocument> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const page = await Page.create({
    path,
    creator: user._id,
    lastUpdateUser: user._id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    redirectTo: null,
    grant: options.grant ?? Page.GRANT_PUBLIC,
    status: options.status ?? 'published',
    grantedUsers: options.grantedUsers ?? [user._id],
  });
  const revision = await Revision.prepareRevision(page, 'body', user as UserDocument, { format: 'markdown' });
  await pushRevisionForTest(page, revision, user as UserDocument);
  if (options.head) {
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: options.head._id, authorizationPath: path } });
  }
  return (await Page.findById(page._id)) as PageDocument;
}

/** A redirect stub, inserted raw (its pointer as the given head, if any). */
export async function rawStub(
  path: string,
  redirectTo: string,
  options: { head?: PolicySnapshotHead | null; creator?: Types.ObjectId } = {},
): Promise<Types.ObjectId> {
  const Page = crowi.model('Page');
  const inserted = await Page.collection.insertOne({
    path,
    redirectTo,
    status: 'published',
    grant: 1,
    grantedUsers: options.creator ? [options.creator] : [],
    creator: options.creator ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...(options.head ? { effectiveAccessPolicyId: options.head._id, authorizationPath: path } : {}),
  });
  return inserted.insertedId as unknown as Types.ObjectId;
}

/** Switch the marker-producing arm on (and model authority, when asked) for one case. */
export async function armOn(authority: 'legacy' | 'model' = 'legacy'): Promise<void> {
  await enableArmsForTest('page-marker-producers');
  if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
}

/** Back to the shipped state: every arm off, legacy authority. */
export async function armOff(): Promise<void> {
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
}

/** The shared dispatcher with an invalidation port that accepts (production registers it in the realtime leaf). */
export const acceptingDispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });

export async function loadUser(id: Types.ObjectId): Promise<UserDocument> {
  return (await crowi.model('User').findById(id)) as UserDocument;
}

type CommandInput = Partial<Omit<HierarchyCommandRequest, 'actor'>> & Pick<HierarchyCommandRequest, 'command'> & { actor: { _id: Types.ObjectId } };

/** Drive the command entrance as a route would. The fingerprint names the request fields the test varies. */
export async function runHierarchyCommand(input: CommandInput): Promise<HierarchyCommandOutcome> {
  const actor = await loadUser(input.actor._id);
  const request: HierarchyCommandRequest = {
    idempotencyKey: hierarchyKey(),
    source: 'web',
    pageId: null,
    oldPath: null,
    newPath: null,
    includeDescendants: false,
    createRedirect: input.command === 'trash',
    strategy: null,
    dispatcher: acceptingDispatcher(),
    ...input,
    fingerprint: '',
    actor,
  };
  request.fingerprint =
    input.fingerprint ??
    createHash('sha256')
      .update(
        JSON.stringify({
          command: request.command,
          pageId: request.pageId ? String(request.pageId) : null,
          oldPath: request.oldPath,
          newPath: request.newPath,
          includeDescendants: request.includeDescendants,
          createRedirect: request.createRedirect,
          strategy: request.strategy,
          previewToken: request.previewToken ?? null,
          scopeConfirmationDigest: request.scopeConfirmationDigest ?? null,
          confirmDestructive: request.confirmDestructive ?? null,
          confirmationDigest: request.confirmationDigest ?? null,
          confirmationReason: request.confirmationReason ?? null,
        }),
      )
      .digest('hex');
  return executeHierarchyCommand(crowi, request);
}

/** Build the plan a model execute must match: the preview the caller would have received. */
export async function planFor(input: Omit<MovePlanRequest, 'actor'> & { actor: { _id: Types.ObjectId } }): Promise<MovePlan> {
  const built = await buildMovePlan(crowi, { ...input, actor: await loadUser(input.actor._id) });
  if (!built.ok) throw new Error(`plan refused: ${JSON.stringify(built.refusal)}`);
  return built.plan;
}

/** The execute fields a model preview asks for (its token, the scope confirmation and, when asked, the destructive one). */
export const confirmationOf = (plan: MovePlan) => ({
  previewToken: plan.previewToken ?? undefined,
  scopeConfirmationDigest: plan.confirmation.scopeEffect?.digest,
  ...(plan.confirmation.destructive
    ? { confirmDestructive: true, confirmationDigest: plan.confirmation.destructive.digest, confirmationReason: plan.confirmation.destructive.reason }
    : {}),
});

/** Every Page this process can see under a prefix, by path, with what a move changes. */
export async function pagesUnder(prefix: string): Promise<Record<string, Record<string, unknown>>> {
  const rows = await collectionOf('pages')
    .find({ path: { $regex: `^(/trash)?${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } })
    .toArray();
  return Object.fromEntries(rows.map((row) => [row.path as string, row as Record<string, unknown>]));
}

export const randomTag = (): string => randomUUID().slice(0, 8);
