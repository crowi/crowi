import { isRecord } from 'src/models/authorization-model-support';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';
import { registerPolicyRestoreSourceCheck } from './access-change-restore';
import { createPagePolicyEditResumer, isPagePolicyEdit } from './anchor-ops';
import type { AuthorizationOperationPorts } from './authorization-operation-types';
import type { AuthorizationOperationResumer, AuthorizationOperationResumerMap } from './authorization-operations';
import { registerBatchMoveExtension } from './batch-move-operations';
import { registerHierarchyMoveExtension } from './hierarchy-operations';
import { createHierarchyOperationResumer, isPointerOperation, isPointerOperationModeKnown } from './pointer-operation';
import { createRecoveryRepairResumer } from './recovery-repair';

/**
 * O-7: the one place that decides which resumer drives a stored page access operation, shared by every request
 * route and the administrator sweep. The root policy replacement keeps its own resumer; a page policy replacement,
 * an anchor install / removal and every hierarchy extension go to this leaf's resumers; a visibility change and a
 * link claim keep the mutation leaf's. A page-access command or extension mode nothing here knows is left pending —
 * never driven by a generic root or transition resumer that does not know what it writes.
 */

const ROOT_POLICY_COMMAND = 'admin.access.root-policy.replace';

const unregistered: AuthorizationOperationResumer = {
  inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
  resume: async () => 'pending',
};

/** Whether a stored page-transition belongs to the hierarchy domain (a page-access command, or an intent naming a pointer mode). */
const isHierarchyDomain = (operation: Pick<AuthorizationOperationDocument, 'command' | 'intent'>): boolean =>
  operation.command.startsWith('pages.hierarchy.') || isPointerOperation(operation);

const modeOf = (operation: Pick<AuthorizationOperationDocument, 'intent'>): string | null =>
  isRecord(operation.intent) && typeof operation.intent.mode === 'string' ? operation.intent.mode : null;

function route(choose: (operation: AuthorizationOperationDocument) => AuthorizationOperationResumer): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: (crowi, operation) => choose(operation).inspectDurableIntentEvidence(crowi, operation),
    resume: (crowi, operation, token, context) => choose(operation).resume(crowi, operation, token, context),
  };
}

export interface PageAccessResumerSources {
  /** The root policy replacement's resumer (admin operations). */
  rootPolicyEdit: AuthorizationOperationResumer;
  /** The mutation leaf's resumers: the visibility change (with its shared transition fallback) and the link claim. */
  visibility: AuthorizationOperationResumer;
  claimChange: AuthorizationOperationResumer;
}

/**
 * Build the `policy-edit`, `page-transition`, `claim-change` and `recovery-repair` resumers every dispatcher of this
 * instance registers. The `recovery-repair` slot is the obligation-only driver: a dispatcher never runs a repair's
 * domain, which only the stopped-maintenance entry can.
 */
export function registerPageAccessOperationResumers(
  sources: PageAccessResumerSources,
  options: { ports?: AuthorizationOperationPorts } = {},
): Pick<AuthorizationOperationResumerMap, 'policy-edit' | 'page-transition' | 'claim-change' | 'recovery-repair'> {
  // The path moves plug into the coordinator here, the one place every dispatcher's resumers are built, so a request
  // route and the administrator sweep drive `pages.hierarchy.*` operations with the same extension.
  registerHierarchyMoveExtension();
  registerBatchMoveExtension();
  registerPolicyRestoreSourceCheck();
  const pagePolicyEdit = createPagePolicyEditResumer(options);
  const hierarchy = createHierarchyOperationResumer(options);
  return {
    'policy-edit': route((operation) => {
      if (operation.command === ROOT_POLICY_COMMAND) return sources.rootPolicyEdit;
      if (isPagePolicyEdit(operation)) return pagePolicyEdit;
      return unregistered;
    }),
    'page-transition': route((operation) => {
      if (!isHierarchyDomain(operation)) return sources.visibility;
      const mode = modeOf(operation);
      if (mode !== null && isPointerOperationModeKnown(mode)) return hierarchy;
      return unregistered;
    }),
    'claim-change': sources.claimChange,
    'recovery-repair': createRecoveryRepairResumer(options),
  };
}
