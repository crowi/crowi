import { CREATION_PUBLICATION_ADAPTERS } from './hierarchy-creation';
import { markerProducerInterlockSites, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES, type PageWriteCommand, type PageWriteSite } from './page-write-registry';
import { isHierarchyExtensionRegistered } from './pointer-operation';

/**
 * A-2: whether this build's creation protocol is complete enough for the `page-marker-producers` arm, answered from
 * its own typed declarations — never a source scan at runtime and never another replica. Every input is a build
 * fact the source gate and the creation tests back; a missing one keeps the answer false.
 */

const PHASE4 = 'feature-rbac-phase4-hierarchy-operations';

/** The path-move extension spec-b connects; until it is registered the redirect stub port does not exist. */
export const REDIRECT_STUB_EXTENSION_MODE = 'hierarchy-move';

const HIERARCHY_CREATION_SITES = [
  'packages/api/src/models/page.ts#createPage:create',
  'packages/api/src/models/page.ts#createDraftPage:create',
  'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation',
  'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation',
] as const;

export interface HierarchyCreationClosureInputs {
  readonly sites: readonly Pick<PageWriteSite, 'key' | 'landed' | 'interlocked' | 'ownerLeaf'>[];
  readonly commands: readonly Pick<PageWriteCommand, 'id' | 'landed'>[];
  /** Which creation adapters (user, draft, system home) publish through the creation protocol. */
  readonly adapters: Readonly<Record<'user' | 'draft' | 'user-home', boolean>>;
  /** Whether spec-b's redirect stub port is registered. */
  readonly redirectStubPort: boolean;
}

/** The pure verdict, for the readiness tests: every creation site landed and interlocked, every adapter connected, the stub port present. */
export function evaluateHierarchyCreationClosure(inputs: HierarchyCreationClosureInputs): boolean {
  const byKey = new Map(inputs.sites.map((site) => [site.key, site]));
  const sitesReady = HIERARCHY_CREATION_SITES.every((key) => {
    const site = byKey.get(key);
    return !!site && site.landed && site.interlocked === true;
  });
  const createPage = inputs.commands.find((command) => command.id === 'create-page');
  const adaptersReady = Object.values(inputs.adapters).every(Boolean);
  return sitesReady && !!createPage?.landed && adaptersReady && inputs.redirectStubPort;
}

/** `creation-protocol`: the creation closure of this build. False until spec-b registers the redirect stub port. */
export async function isHierarchyCreationReady(): Promise<boolean> {
  return evaluateHierarchyCreationClosure({
    sites: PAGE_WRITE_SITES,
    commands: PAGE_WRITE_COMMANDS,
    adapters: CREATION_PUBLICATION_ADAPTERS,
    redirectStubPort: isHierarchyExtensionRegistered(REDIRECT_STUB_EXTENSION_MODE),
  });
}

/**
 * Whether every user-reachable pinned writer this leaf owns is landed and interlocked. The shared
 * `user-pinned-writers-interlocked` closure stays the AND over every leaf's sites; this answers for this leaf alone.
 */
export function areHierarchyWritersInterlocked(sites: readonly PageWriteSite[] = PAGE_WRITE_SITES): boolean {
  return markerProducerInterlockSites(sites)
    .filter((site) => site.ownerLeaf === PHASE4)
    .every((site) => site.landed && site.interlocked === true);
}
