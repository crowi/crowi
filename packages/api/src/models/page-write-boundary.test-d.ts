/**
 * The sanctioned Page writer's type surface: keys are a closed union, every write names its Crowi, only the
 * operators (and fields) of the site's profile can be expressed, and nothing generic is reachable from it.
 */
import type Crowi from 'src/crowi';
import type { PageDocument } from './page';
import { acquirePageWriteSite, type SanctionedPageWriter } from './page-write-site';

declare const crowi: Crowi;
declare const id: import('mongoose').Types.ObjectId;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const drain = acquirePageWriteSite('service/page-history/materialize.ts#drainPendingHistoryEntry');
const enter = acquirePageWriteSite('service/page-history/transition.ts#enterTransition');
const allocate = acquirePageWriteSite('service/page-history/content-sequence.ts#allocateContentSequence');

// Case: requires crowi on every writer method rejects unregistered keys and prevents generic model query writer save and arbitrary operator exposure while preserving hydrated findOneAndUpdate results

// An unregistered site key is a compile error.
// @ts-expect-error not a registered Page write site
acquirePageWriteSite('service/not-a-site.ts#nothing');
// @ts-expect-error a bare string is not a key either
acquirePageWriteSite('drainPendingHistoryEntry' as string);

// Every method takes the Crowi first.
// @ts-expect-error the crowi argument is required
drain.updateOne({ _id: id }, { $unset: { pendingHistoryEntry: '' } });
// @ts-expect-error the crowi argument is required
enter.findOneAndUpdate({ _id: id }, { $set: { path: '/x' } }, { returnDocument: 'after' });

// Only the operators of the profile can be expressed.
drain.updateOne(crowi, { _id: id }, { $unset: { pendingHistoryEntry: '' } });
// @ts-expect-error the drain site declares $unset only
drain.updateOne(crowi, { _id: id }, { $set: { pendingHistoryEntry: null } });
// @ts-expect-error the drain site cannot increment
drain.updateOne(crowi, { _id: id }, { $inc: { collabLifecycleVersion: 1 } });
enter.findOneAndUpdate(
  crowi,
  { _id: id },
  { $set: { path: '/x', status: 'renaming', historyTransition: null }, $inc: { collabLifecycleVersion: 1 } },
  { returnDocument: 'after' },
);
// @ts-expect-error enterTransition declares no $unset
enter.findOneAndUpdate(crowi, { _id: id }, { $unset: { path: '' } }, { returnDocument: 'after' });
allocate.updateOne(crowi, { _id: id }, { $set: { historySequence: 1 } });
// @ts-expect-error an arbitrary operator name is not expressible
allocate.updateOne(crowi, { _id: id }, { $rename: { a: 'b' } });

// The writer exposes no generic Model, Query, save() path or free-form update.
// @ts-expect-error no generic find
drain.find({});
// @ts-expect-error no save path
drain.save();
// @ts-expect-error no generic updateMany
drain.updateMany(crowi, {}, {});
// @ts-expect-error no deleteOne
drain.deleteOne(crowi, {});
// Only the deletion site's profile declares the exact-identity delete.
acquirePageWriteSite('service/page-history/deletion.ts#deletePageWithMode').deleteOne(crowi, {
  _id: id,
  historyTransition: null,
  accessPolicyTransition: null,
});
// A dynamically built update (a spread of caller data) is judged against the profile at run time, by operator and field name.
allocate.updateOne(crowi, { _id: id }, { $set: { ...({} as Record<string, unknown>), historySequence: 2 } });

// findOneAndUpdate keeps handing back a hydrated document (or null): its own save() is judged by the source gate, not the type.
export type FindOneAndUpdateResult = Expect<Equal<ReturnType<typeof enter.findOneAndUpdate>, Promise<PageDocument | null>>>;
export type WriterKeyIsPreserved = Expect<Equal<typeof drain, SanctionedPageWriter<'service/page-history/materialize.ts#drainPendingHistoryEntry'>>>;

/** The assertions above, gathered under the name the implementation map gives them: each is `true` or the file does not compile. */
export type SanctionedPageWriterTypeAssertions = [FindOneAndUpdateResult, WriterKeyIsPreserved];
