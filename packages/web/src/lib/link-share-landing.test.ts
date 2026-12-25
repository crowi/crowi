import { describe, expect, it } from 'vitest';
import { markLinkShareLanding, takeLinkShareLanding } from './link-share-landing';

describe('link share landing', () => {
  it('is taken once, by the page it marked only', () => {
    markLinkShareLanding('a');

    expect(takeLinkShareLanding('b')).toBe(false);
    expect(takeLinkShareLanding('a')).toBe(true);
    expect(takeLinkShareLanding('a')).toBe(false);
  });
});
