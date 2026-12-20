import type { PageListLifecycle, PageListReadScope } from 'src/service/page-list-read-scope';

export type PageListReadAuthorizer = (input: Readonly<{ actorId: string; lifecycle: PageListLifecycle }>) => Promise<PageListReadScope>;
