import type { RenderedAstValue } from '@crowi/api-contract';

/** Chooses the `renderedAst` a response carries: the sanitised envelope for declared clients, the stored bare Root for everyone else. */
export type PickRenderedAstShape = (requestedVersion: number | undefined, root: unknown) => RenderedAstValue | undefined;

/**
 * A stored or derived `renderedAst` is a bare mdast Root and `Revision.renderedAst` persists nothing else, so the
 * published union accepts it as it is. The value is returned unchanged: it is neither validated nor copied here.
 */
export const asBareRenderedAst = (root: unknown): RenderedAstValue | undefined => root as RenderedAstValue | undefined;
