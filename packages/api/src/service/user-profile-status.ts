import { UserPublicStatus } from '@crowi/api-contract';

/**
 * Whether an account has a profile to show. A suspended user is gone but the pages they wrote stay browseable (they
 * appear under `/user/<username>/...`), so hiding only the profile is a broken link, not privacy. Registered, invited
 * and deleted accounts never had (or no longer have) one.
 */
export const isViewableUserStatus = (status: number | undefined): boolean => status === UserPublicStatus.ACTIVE || status === UserPublicStatus.SUSPENDED;
