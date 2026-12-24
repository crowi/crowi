// @vitest-environment node
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { describe, expect, it } from 'vitest';

import nextConfig from '../next.config';

describe('next.config proxyClientMaxBodySize', () => {
  it('lets an upload at the api size ceiling, plus multipart framing, through the rewrite untruncated', () => {
    const limit = nextConfig(PHASE_PRODUCTION_BUILD).experimental?.proxyClientMaxBodySize;
    expect(typeof limit).toBe('number');
    expect(limit as number).toBeGreaterThanOrEqual(50 * 1024 * 1024 + 64 * 1024);
  });
});
