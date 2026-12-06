import { assertProtectedWriteArmComplete } from './protected-page-write';
import {
  markerProducerInterlockSites,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_SITES,
  type PageWriteCommand,
  type PageWriteSite,
  PROTECTED_CONTENT_WRITER_CLOSURES,
  type ProtectedContentWriterClosure,
} from './page-write-registry';

/**
 * The two activation closures the mutation leaf owns, answered from this build's typed registry: a boolean, computed
 * in the process that runs the activation migration, never a scan of the source or of other replicas. A partial
 * answer is never widened into a whole one — an entry another leaf still owes keeps the closure false.
 */

const PHASE3 = 'feature-rbac-phase3-mutation-levels';

export interface MutationWriteClosureInputs {
  readonly sites: readonly Pick<PageWriteSite, 'ownerLeaf' | 'landed'>[];
  readonly commands: readonly Pick<PageWriteCommand, 'ownerLeaf' | 'landed'>[];
  readonly writers: Readonly<Record<string, ProtectedContentWriterClosure>>;
}

/**
 * `page-write-source-gate`: every site and command this leaf owns has landed (a removed one landed as its tombstone),
 * and every content-pointer writer — this leaf's and the realtime leaf's collab pointer — has its whole arm: the
 * base-pinned compare-and-set, staging and reader reachability. That `push-revision` and `update-page` were landed
 * by phase 1 does not, on its own, make this true.
 */
export function evaluateMutationWriteClosure(inputs: MutationWriteClosureInputs): boolean {
  const ownSitesLanded = inputs.sites.filter((site) => site.ownerLeaf === PHASE3).every((site) => site.landed);
  const ownCommandsLanded = inputs.commands.filter((command) => command.ownerLeaf === PHASE3).every((command) => command.landed);
  const writersComplete = Object.values(inputs.writers).every(
    (writer) =>
      assertProtectedWriteArmComplete({
        basePinnedCas: writer.basePinnedCas,
        revisionStaging: writer.revisionStaging,
        readerReachability: writer.readerReachability,
      }).ok,
  );
  return ownSitesLanded && ownCommandsLanded && writersComplete;
}

export async function isMutationWriteClosureReady(): Promise<boolean> {
  return evaluateMutationWriteClosure({ sites: PAGE_WRITE_SITES, commands: PAGE_WRITE_COMMANDS, writers: PROTECTED_CONTENT_WRITER_CLOSURES });
}

/**
 * `user-pinned-writers-interlocked`: every user-reachable writer of a pinned field is landed AND declared interlocked
 * (its writes pin both transitions null, or the one marker its own operation holds). No entry is left out: the
 * hierarchy leaf's creation and moves and the realtime leaf's collab writers keep this false until they land.
 */
export function evaluateUserPinnedWritersInterlocked(sites: readonly PageWriteSite[]): boolean {
  return markerProducerInterlockSites(sites).every((site) => site.landed && site.interlocked === true);
}

export async function areUserPinnedWritersInterlocked(): Promise<boolean> {
  return evaluateUserPinnedWritersInterlocked(PAGE_WRITE_SITES);
}
