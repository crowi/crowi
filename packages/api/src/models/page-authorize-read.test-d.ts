/** The row `Page.authorizePageReadById` returns is refused wherever a populated Page is expected. */
import { toPageMutationRowSource, toPageViewRowSource } from 'src/util/page-response';
import type { PageDocument, ReadAuthorizedPageRow } from './page';

declare const row: ReadAuthorizedPageRow;

export const id: import('mongoose').Types.ObjectId = row._id;
// @ts-expect-error the row is not a Page document
export const document: PageDocument = row;
// @ts-expect-error the view response reads populated users and the Revision
toPageViewRowSource(row);
// @ts-expect-error so does the like / unlike response
toPageMutationRowSource(row);
