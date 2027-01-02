/**
 * `pageToResponse` is typed from the published contract: callers get a general Page, a caller-access Page, or
 * (after `hasProjectedRevision`) a Page that carries its Revision, and nothing the contract does not promise.
 */
import type { Page, PageCallerAccess, PageWithCallerAccess, PageWithRevision, PageWithRevisionAndCallerAccess } from '@crowi/api-contract';
import type { PageDocument } from 'src/models/page';
import { type EnrichedPage, hasProjectedRevision, type PageLike, type PageToResponseOptions, pageToResponse } from './page-response';

declare const enriched: EnrichedPage;
declare const unenriched: PageLike;
declare const documentOnly: PageDocument;
declare const options: PageToResponseOptions;
declare const access: PageCallerAccess;
declare const nullableAccess: PageCallerAccess | null;
declare const maybeAccess: PageCallerAccess | null | undefined;

export function checkPageResponseTypes(): void {
  const general = pageToResponse(enriched);
  const asPage: Page = general;
  const withOptions = pageToResponse(enriched, options);
  const withUndefined = pageToResponse(enriched, { access: undefined });
  const asPageToo: Page = withOptions;
  const asPageThree: Page = withUndefined;

  const withAccess = pageToResponse(enriched, { access });
  const withNull = pageToResponse(enriched, { access: null });
  const withEither = pageToResponse(enriched, { access: nullableAccess });
  const callerAccess: PageWithCallerAccess = withAccess;
  const callerNull: PageWithCallerAccess = withNull;
  const callerEither: PageWithCallerAccess = withEither;

  if (hasProjectedRevision(general)) {
    const withRevision: PageWithRevision = general;
    // @ts-expect-error a narrowed page without caller access is not a caller-access page
    const noAccess: PageWithRevisionAndCallerAccess = general;
    void [withRevision, noAccess];
  }
  if (hasProjectedRevision(withAccess)) {
    const both: PageWithRevisionAndCallerAccess = withAccess;
    void both;
  }

  // @ts-expect-error the revision is optional until narrowed
  const unnarrowed: PageWithRevision = general;
  // @ts-expect-error access is optional unless the options carry it
  const needsAccess: PageWithCallerAccess = general;
  // @ts-expect-error an access that may be undefined does not guarantee the field
  const maybe: PageWithCallerAccess = pageToResponse(enriched, { access: maybeAccess });
  // @ts-expect-error the revision is never a bare id
  const revisionString: string = general.revision;
  // @ts-expect-error a page that never went through populatePageRelationData has no relation counts
  pageToResponse(unenriched);
  // @ts-expect-error a document is not enriched either
  pageToResponse(documentOnly);

  void [asPage, asPageToo, asPageThree, callerAccess, callerNull, callerEither, unnarrowed, needsAccess, maybe, revisionString];
}
