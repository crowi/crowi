import * as m from '@paraglide/messages.js';

/**
 * The warning shown before a permission change that takes link access away. `count` is how many people who joined
 * through a shared link lose access (`null` when it could not be counted); `linkShareRevoked` says whether shared links
 * of the Pages that change policy stop working (`null` when that could not be checked).
 */
export function linkClaimRetirementCopy(input: { count: number | null; linkShareRevoked: boolean | null }): { title: string; body: string } {
  const people =
    input.count === null
      ? m['edit.page_access.confirm_link_claims_unknown']()
      : input.count === 1
        ? m['edit.page_access.confirm_link_claims_one']()
        : input.count > 1
          ? m['edit.page_access.confirm_link_claims_count']({ count: input.count })
          : null;
  const links =
    input.linkShareRevoked === null
      ? m['edit.page_access.confirm_link_share_maybe_revoked']()
      : input.linkShareRevoked
        ? m['edit.page_access.confirm_link_share_revoked']()
        : null;
  return { title: m['edit.page_access.confirm_link_claims_title'](), body: [people, links].filter((line) => line !== null).join('\n') };
}
