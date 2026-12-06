import { HIERARCHY_MOVE_MODE, registerHierarchyMoveExtension } from './hierarchy-operations';
import {
  areHierarchyWritersInterlocked,
  evaluateHierarchyCreationClosure,
  isHierarchyCreationReady,
  REDIRECT_STUB_EXTENSION_MODE,
} from './hierarchy-readiness';
import { PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES } from './page-write-registry';
import { isHierarchyExtensionRegistered, unregisterHierarchyOperationExtensionForTests } from './pointer-operation';

/** A-2: the creation-protocol closure is a build fact, false until the redirect stub port is registered. */
describe('hierarchy creation readiness', () => {
  const ready = {
    sites: PAGE_WRITE_SITES,
    commands: PAGE_WRITE_COMMANDS,
    adapters: { user: true, draft: true, 'user-home': true },
    redirectStubPort: true,
  } as const;

  it('is true only when every creation site, adapter and the redirect stub port are in place', () => {
    expect(evaluateHierarchyCreationClosure(ready)).toBe(true);
    expect(evaluateHierarchyCreationClosure({ ...ready, redirectStubPort: false })).toBe(false);
    expect(evaluateHierarchyCreationClosure({ ...ready, adapters: { ...ready.adapters, draft: false } })).toBe(false);
    expect(
      evaluateHierarchyCreationClosure({
        ...ready,
        sites: PAGE_WRITE_SITES.map((site) => (site.key === 'packages/api/src/models/page.ts#createPage:create' ? { ...site, interlocked: false } : site)),
      }),
    ).toBe(false);
    expect(evaluateHierarchyCreationClosure({ ...ready, commands: PAGE_WRITE_COMMANDS.filter((command) => command.id !== 'create-page') })).toBe(false);
  });

  it('AC-14: is true only once the hierarchy-move extension (the redirect stub port) is registered, and false while it is not', async () => {
    expect(HIERARCHY_MOVE_MODE).toBe(REDIRECT_STUB_EXTENSION_MODE);
    unregisterHierarchyOperationExtensionForTests(HIERARCHY_MOVE_MODE);
    try {
      expect(isHierarchyExtensionRegistered(REDIRECT_STUB_EXTENSION_MODE)).toBe(false);
      expect(await isHierarchyCreationReady()).toBe(false);
      registerHierarchyMoveExtension();
      // Registering is idempotent: a second call neither throws nor registers twice.
      registerHierarchyMoveExtension();
      expect(isHierarchyExtensionRegistered(REDIRECT_STUB_EXTENSION_MODE)).toBe(true);
      expect(await isHierarchyCreationReady()).toBe(true);
    } finally {
      registerHierarchyMoveExtension();
    }
  });

  it('declares the creation writers landed and interlocked, and the leaf closure true now that every other pinned writer is too', () => {
    const creationKeys = [
      'packages/api/src/models/page.ts#createPage:create',
      'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation',
      'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation',
    ];
    for (const key of creationKeys) {
      const site = PAGE_WRITE_SITES.find((candidate) => candidate.key === key);
      expect({ key, landed: site?.landed, interlocked: site?.interlocked }).toEqual({ key, landed: true, interlocked: true });
    }
    expect(areHierarchyWritersInterlocked()).toBe(true);
    // One user-reachable pinned writer taken back turns it red again.
    const pinned = PAGE_WRITE_SITES.findIndex((site) => site.key === 'packages/api/src/models/page.ts#createPage:create');
    expect(areHierarchyWritersInterlocked(PAGE_WRITE_SITES.map((site, i) => (i === pinned ? { ...site, interlocked: false } : site)))).toBe(false);
  });
});
