import type { BacklinkReadRow, BacklinkRepository } from 'src/repository/backlink-repository';
import type { ListBacklinks } from 'src/service/backlink-list';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import type { UserPublicSource } from 'src/util/user-public-response';

declare const row: BacklinkReadRow;
declare const repository: BacklinkRepository;
declare const scope: PageListReadScope;
declare const list: ListBacklinks;
declare const author: UserPublicSource;

// A normal row has string ids and a plain author; the stored date stays unknown.
const normal: BacklinkReadRow = {
  kind: 'row',
  id: 'a',
  fromPage: { id: 'p', path: '/x' },
  fromRevision: { id: 'r', author },
  storedUpdatedAt: new Date(),
};
const odd: BacklinkReadRow = { ...normal, storedUpdatedAt: { anything: 1 } };

if (row.kind === 'row') {
  const id: string = row.id;
  const stored: unknown = row.storedUpdatedAt;
  // @ts-expect-error the stored date is not narrowed to a Date
  const asDate: Date = row.storedUpdatedAt;
  // @ts-expect-error an id is a string, not an ObjectId
  const objectId: { toHexString(): string } = row.id;
  void [id, stored, asDate, objectId];
} else {
  // @ts-expect-error an invalid-id row carries no id
  void row.id;
}

// @ts-expect-error a row cannot carry a Mongoose document
const withDocument: BacklinkReadRow = { ...normal, fromPage: { id: 'p', path: '/x', toObject: () => ({}) } as { id: string; path: string }, extra: 1 };

// The port takes a plain target id, a plain scope and a window.
void repository.listReadableByTarget('t', scope, { offset: 0, fetchLimit: 21 });
// @ts-expect-error the target id is a string
void repository.listReadableByTarget({ toHexString: () => 't' }, scope, { offset: 0, fetchLimit: 21 });
// @ts-expect-error a window needs both fields
void repository.listReadableByTarget('t', scope, { offset: 0 });

// The service result is a plain union a caller can narrow.
void list({ actorId: 'a', pageId: 'p', limit: 20, offset: 0 }).then((result) => {
  if (result.kind === 'ok') {
    const rows: readonly BacklinkReadRow[] = result.rows;
    const hasNext: boolean = result.hasNext;
    void [rows, hasNext];
  } else {
    // @ts-expect-error a hidden result has no rows
    void result.rows;
  }
});
// @ts-expect-error the input needs the actor
void list({ pageId: 'p', limit: 20, offset: 0 });

export { odd, withDocument };
