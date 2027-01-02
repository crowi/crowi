import { describe, expect, it } from 'vitest';
import { findForbiddenModules } from './bundle-guard';

const root = '/repo/node_modules/.pnpm';

describe('findForbiddenModules', () => {
  it('finds the web editor assembly, the API client, React and the contract package', () => {
    const forbidden = [
      '/repo/packages/web/src/components/editor/build-extensions.ts',
      '/repo/packages/web/src/lib/api-client.ts',
      `${root}/react@19.2.3/node_modules/react/index.js`,
      `${root}/react-dom@19.2.3_react@19.2.3/node_modules/react-dom/client.js`,
      '/repo/packages/api-contract/dist/index.js',
      '/repo/node_modules/@crowi/api-contract/dist/index.js',
    ];

    expect(findForbiddenModules(forbidden)).toEqual(forbidden);
  });

  it('lets the shared parts through', () => {
    const allowed = [
      '/repo/packages/web/src/components/editor/base-extensions.ts',
      '/repo/packages/web/src/components/editor/composition-hold.ts',
      '/repo/packages/web/src/lib/collab-inbound-gate.ts',
      `${root}/yjs@13.6.8/node_modules/yjs/dist/yjs.mjs`,
      `${root}/y-codemirror.next@0.3.5/node_modules/y-codemirror.next/src/index.js`,
    ];

    expect(findForbiddenModules(allowed)).toEqual([]);
  });
});
