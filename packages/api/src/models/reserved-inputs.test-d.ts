/** The Page statics a request reaches take none of the ids and dates core internals may choose. */
import type { CreatePageOptions, PageModel } from './page';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type CreatePageTakesNoReservation = Expect<
  Equal<Extract<keyof CreatePageOptions, 'reserved' | 'createdAt' | 'updatedAt' | 'manifestId' | 'importReservation'>, never>
>;
export type CreateDraftPageTakesNoOptions = Expect<Equal<Parameters<PageModel['createDraftPage']>['length'], 3>>;
