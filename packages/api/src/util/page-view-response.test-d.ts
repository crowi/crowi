/**
 * Type-level gates for the page view response helpers. Nothing here runs: `pnpm --filter @crowi/api type-check`
 * compiles it through `tsconfig.typecheck.json`, and every `@ts-expect-error` below must actually be an error.
 */
import type { PageWithRevision, PageWithRevisionAndCallerAccess, Revision } from '@crowi/api-contract';
import type { RevisionDetailJson } from 'src/hono/handlers/revision-detail';
import { pickRenderedAstShape } from './rendered-ast-negotiation';
import type { PickRenderedAstShape } from './rendered-ast-value';
import { type ProjectedPageResponse, type ProjectedPageResponseWithCallerAccess, withRequiredRevisionForResponse } from './page-view-response';

declare const withAccess: ProjectedPageResponseWithCallerAccess;
declare const withoutAccess: ProjectedPageResponse;

export function checkRequiredRevision(): void {
  const both: PageWithRevisionAndCallerAccess = withRequiredRevisionForResponse(withAccess);
  const plain: PageWithRevision = withRequiredRevisionForResponse(withoutAccess);
  // @ts-expect-error a page without caller access does not become a caller-access page
  const noAccess: PageWithRevisionAndCallerAccess = withRequiredRevisionForResponse(withoutAccess);
  void [both, plain, noAccess];
}

export function checkAstNegotiation(): void {
  // The picked value goes into a Revision without a cast.
  const revision: Pick<Revision, 'renderedAst'> = { renderedAst: pickRenderedAstShape(undefined, {}) };
  const asPicker: PickRenderedAstShape = pickRenderedAstShape;
  const detail: Pick<RevisionDetailJson, 'renderedAst'> = { renderedAst: asPicker(1, {}) };
  // @ts-expect-error the picked value is a rendered AST or undefined, not an arbitrary value
  const notAst: number = pickRenderedAstShape(undefined, {});
  // @ts-expect-error a picker that answers an arbitrary value is not a PickRenderedAstShape
  const loose: PickRenderedAstShape = (_version: number | undefined, root: unknown): unknown => root;
  void [revision, detail, notAst, loose];
}
