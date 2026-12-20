import type { ActivityReference } from 'src/repository/activity-repository';
import type { PageMutationRow } from 'src/repository/page-repository';

import type { PageLikeDependencies } from 'src/service/page-like';
import type { SetWatchStatus } from 'src/service/page-watch-write';

declare const deps: PageLikeDependencies;

// Ids are strings and dates are Dates at every port.
deps.likes.add('a'.repeat(24), 'b'.repeat(24));
// @ts-expect-error a Mongo ObjectId is not a port id
deps.likes.add({ toHexString: () => 'a' }, 'b'.repeat(24));
// @ts-expect-error the actor id is a string
deps.likes.existsByPageAndUser('a', 1);
// @ts-expect-error a Document is not accepted where the repository takes ids
deps.activities.savePageLike({ _id: 'a' }, 'b');
// @ts-expect-error a filter is not accepted: the repository builds its own
deps.activities.findPageLikes('a', 'b', { action: 'LIKE' });
// @ts-expect-error deletePageLikes needs the references that were found
deps.activities.deletePageLikes('a', 'b');

declare const reference: ActivityReference;
deps.startLikeNotifications(reference);
// @ts-expect-error an id string is not a reference
deps.startLikeNotifications('a');

declare const row: PageMutationRow;
const created: Date | null = row.createdAt;
const updated: Date | null = row.updatedAt;
// @ts-expect-error dates are Dates or null, never strings
const asString: string = row.createdAt;
// @ts-expect-error a mutation row carries no render meta
const meta = row.revision?.meta;

declare const setWatch: SetWatchStatus;
setWatch({ pageId: 'a', actorId: 'b', watching: true });
// @ts-expect-error watching is a boolean
setWatch({ pageId: 'a', actorId: 'b', watching: 'yes' });

export { asString, created, meta, updated };
