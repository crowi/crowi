import {
  PAGE_LEVEL_SCOPE_REQUIREMENTS,
  PAGE_OPERATION_REQUIREMENTS,
  type PageCallerAccess,
  type PageOperation,
  type PageOperations,
  scopeSatisfies,
} from '@crowi/api-contract';
import { compareLevel, type PagePermissionLevel } from 'src/models/page-permission-level';

/** The credential of one request: its kind and the scopes it holds. Never read from a stored profile. */
export type CallerAccessCredential = Readonly<{
  kind: 'web' | 'pat' | 'oauth';
  scopes: ReadonlySet<string>;
}>;

/** Per operation, whether the target Page's current state (lifecycle, path) permits it at all. Already evaluated; never taken from a request body. */
export type PageOperationEligibility = Readonly<Record<PageOperation, boolean>>;

const OPERATIONS = Object.keys(PAGE_OPERATION_REQUIREMENTS) as PageOperation[];
const LEVELS_DESCENDING: readonly Exclude<PagePermissionLevel, 'none'>[] = ['manage', 'edit', 'comment', 'read'];

/**
 * Apply a credential to the account's level on one Page: each operation is allowed only when the account level,
 * the credential's scopes, the credential kind and the Page's eligibility all permit it, and the effective level
 * is the highest level at or below the account level whose representative scope the credential covers.
 */
export function projectCallerAccess(
  input: Readonly<{ accountLevel: PagePermissionLevel; credential: CallerAccessCredential; eligibility: PageOperationEligibility }>,
): PageCallerAccess {
  const { accountLevel, credential, eligibility } = input;
  const operations = {} as PageOperations;
  for (const operation of OPERATIONS) {
    const requirement = PAGE_OPERATION_REQUIREMENTS[operation];
    operations[operation] =
      eligibility[operation] &&
      compareLevel(accountLevel, requirement.level) >= 0 &&
      scopeSatisfies(requirement.scope, credential.scopes) &&
      (!requirement.webOnly || credential.kind === 'web');
  }
  const effectiveLevel =
    LEVELS_DESCENDING.find((level) => compareLevel(accountLevel, level) >= 0 && scopeSatisfies(PAGE_LEVEL_SCOPE_REQUIREMENTS[level], credential.scopes)) ??
    'none';
  return { authorityMode: 'model', accountLevel, effectiveLevel, operations };
}
