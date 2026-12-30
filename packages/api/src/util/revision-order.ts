/**
 * Record order of a page's revisions, newest first. A missing or null `historySequence` sorts after every number, so
 * unsequenced rows fall back to date and id order. A date can be filled in on import, so it never outranks the number.
 */
export const REVISION_HISTORY_SORT = { historySequence: -1, createdAt: -1, _id: -1 } as const;
