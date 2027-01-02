import { describe, expect, it } from 'vitest';

import { decideRemoteFeed } from './feed-edit-sync';

describe('decideRemoteFeed', () => {
  it.each([
    ['nothing arrived', undefined, false, 'none'],
    ['the same version', 2, false, 'none'],
    ['the same version over a draft', 2, true, 'none'],
    ['an older cached copy', 1, false, 'none'],
    ['a newer copy without a draft', 3, false, 'apply'],
    ['a newer copy over a draft', 3, true, 'notice'],
  ] as const)('answers for %s', (_label, version, dirty, decision) => {
    const remote = version === undefined ? undefined : { version };

    expect(decideRemoteFeed({ remote, baseVersion: 2, dirty })).toBe(decision);
  });
});
