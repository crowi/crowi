import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findPrivateDependencies, readWorkspaceManifests } from './check-package-publishable.mjs';

test('reports a published package that depends on a private workspace package', () => {
  const manifests = [
    { name: '@crowi/api', dependencies: { '@crowi/collab': 'workspace:^', hono: '^4' } },
    { name: '@crowi/plugin-x', peerDependencies: { '@crowi/collab': '*' } },
    { name: '@crowi/collab', private: true },
  ];
  assert.deepEqual(findPrivateDependencies(manifests), [
    { name: '@crowi/api', dependency: '@crowi/collab' },
    { name: '@crowi/plugin-x', dependency: '@crowi/collab' },
  ]);
});

test('ignores private dependents and devDependencies', () => {
  const manifests = [
    { name: '@crowi/runner-app', private: true, dependencies: { '@crowi/web': 'workspace:*' } },
    { name: '@crowi/api', devDependencies: { '@crowi/tsconfig': 'workspace:*' } },
    { name: '@crowi/web', private: true },
    { name: '@crowi/tsconfig', private: true },
  ];
  assert.deepEqual(findPrivateDependencies(manifests), []);
});

test('every published workspace package can be installed from npm', () => {
  assert.deepEqual(findPrivateDependencies(readWorkspaceManifests().map(({ manifest }) => manifest)), []);
});
