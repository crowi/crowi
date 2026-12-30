import * as m from '@paraglide/messages.js';

/**
 * The warning shown before a permission change that takes link access away. `count` is how many people who joined
 * through a shared link lose access (`null` when it could not be counted); `linkShareRevoked` says whether shared links
 * of the Pages that change policy stop working (`null` when that could not be checked). `stillReadable` is set when the
 * permission everyone has keeps the Page open to those people.
 */
export function linkClaimRetirementCopy(input: { count: number | null; linkShareRevoked: boolean | null; stillReadable?: boolean }): {
  title: string;
  body: string;
} {
  const people = input.stillReadable ? recordRemoved(input.count) : accessLost(input.count);
  const links =
    input.linkShareRevoked === null
      ? m['edit.page_access.confirm_link_share_maybe_revoked']()
      : input.linkShareRevoked
        ? m['edit.page_access.confirm_link_share_revoked']()
        : null;
  return { title: m['edit.page_access.confirm_link_claims_title'](), body: [people, links].filter((line) => line !== null).join('\n') };
}

function accessLost(count: number | null): string | null {
  if (count === null) return m['edit.page_access.confirm_link_claims_unknown']();
  if (count === 1) return m['edit.page_access.confirm_link_claims_one']();
  return count > 1 ? m['edit.page_access.confirm_link_claims_count']({ count }) : null;
}

function recordRemoved(count: number | null): string | null {
  if (count === null) return m['access_plan.link_record_removed_unknown']();
  return count > 0 ? m['access_plan.link_record_removed']({ count }) : null;
}
