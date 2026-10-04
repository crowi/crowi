import { areHierarchyWritersInterlocked, evaluateHierarchyCreationClosure, isHierarchyCreationReady } from './hierarchy-readiness';
import { PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES } from './page-write-registry';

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

  it('stays false in this build, which registers no redirect stub port', async () => {
    expect(await isHierarchyCreationReady()).toBe(false);
  });

  it('declares the creation writers landed and interlocked, and the leaf closure false while other pinned writers are not', () => {
    const creationKeys = [
      'packages/api/src/models/page.ts#createPage:create',
      'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation',
      'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation',
    ];
    for (const key of creationKeys) {
      const site = PAGE_WRITE_SITES.find((candidate) => candidate.key === key);
      expect({ key, landed: site?.landed, interlocked: site?.interlocked }).toEqual({ key, landed: true, interlocked: true });
    }
    expect(areHierarchyWritersInterlocked()).toBe(false);
    expect(areHierarchyWritersInterlocked(PAGE_WRITE_SITES.map((site) => ({ ...site, landed: true, interlocked: true })))).toBe(true);
  });
});
