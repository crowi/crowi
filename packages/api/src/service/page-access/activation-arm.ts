import type Crowi from 'src/crowi';
import type { AuthorizationActivationState } from 'src/models/authorization-activation-state';
import { readActivationState } from 'src/models/authorization-activation-state';
import { isPageWriteBoundaryViewInstalled } from 'src/models/page-write-boundary';
import {
  type ActivationArm,
  type ActivationClosure,
  type ActivationReadiness,
  type ActivationReadinessGate,
  readLoadedPluginCapabilities,
} from './model-authority-readiness';
import { assertPluginModelAccessReady, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES, REVISION_READ_SITES } from './page-write-registry';

/**
 * The read side of the activation arms: the boot-time snapshot every Page-writing process runs under, the
 * readiness verdict, and the per-closure prerequisite checks the activation migrations evaluate.
 */

/** Resolves whether one closure holds for this process's own build and loaded plugins. Never throws. */
export type ActivationClosureCheck = (crowi: Crowi) => Promise<boolean>;

const notConnected: ActivationClosureCheck = async () => false;

/**
 * One check per closure. A leaf that lands the mechanism a closure stands for replaces its entry; until then the
 * entry answers false and the arm that requires it cannot be enabled. Deliberately a plain mutable object so the
 * owning leaf (and tests, via `jest.spyOn`) can swap an entry.
 */
export const ACTIVATION_CLOSURE_CHECKS: Record<ActivationClosure, ActivationClosureCheck> = {
  // The registry/source bijection in CI does not show that writers go through staging and the base-pinned CAS.
  'page-write-source-gate': notConnected,
  // The registry/source bijection for Revision readers is enforced by the CI source gate test, which a build
  // cannot ship without passing; whether each reader actually landed is `revision-reader-closure`'s question.
  'revision-read-source-gate': async () => true,
  'revision-reader-closure': async () => REVISION_READ_SITES.every((site) => site.landed),
  'plugin-inventory': async (crowi) => {
    const plugins = readLoadedPluginCapabilities(crowi);
    // No plugin manager is an unknown inventory, not an empty one.
    if (plugins === null) return false;
    return assertPluginModelAccessReady(plugins).ok;
  },
  'creation-protocol': notConnected,
  'recovery-repair-resumer': notConnected,
  // The read predicate excludes `accessPolicyTransition` holders on every read surface, and the read-surface
  // tests (`page-authorization-read`) pin that predicate, so this holds in every build that passed CI.
  'marker-hidden-read-closure': async () => true,
  'user-pinned-writers-interlocked': notConnected,
  'all-page-write-sites-landed': async () => PAGE_WRITE_SITES.every((site) => site.landed) && PAGE_WRITE_COMMANDS.every((command) => command.landed),
  // The view belongs in the `models` boot step, which the CLI runs too, so the CLI applying the migration sees
  // the answer a replica would. Until that step installs it this answers false and `model-authority` stays off.
  'boundary-view-installed': async (crowi) => isPageWriteBoundaryViewInstalled(crowi),
};

/** Evaluate one closure through the table at call time, mapping a throwing check to "does not hold". */
export async function runActivationClosureCheck(crowi: Crowi, closure: ActivationClosure): Promise<boolean> {
  try {
    return (await ACTIVATION_CLOSURE_CHECKS[closure](crowi)) === true;
  } catch {
    return false;
  }
}

/** Whether `arm` is enabled in the stored state. Read-only: it never enables anything. */
export async function assertActivationReady(crowi: Crowi, arm: ActivationArm): Promise<ActivationReadiness> {
  const state = await readActivationState(crowi);
  if (state.arms[arm] === true) return Object.freeze({ ok: true as const, arm, state: 'enabled' as const });
  return Object.freeze({ ok: false as const, arm, reason: 'activation-conflict' as const });
}

export const activationReadinessGate = { assertActivationReady } satisfies ActivationReadinessGate;

const snapshots = new WeakMap<Crowi, AuthorizationActivationState>();

/**
 * Read the arms once at boot and keep them for the process lifetime. Arms change only while every replica is
 * stopped, so the value cannot go stale under a running process. A failed read fails the boot.
 */
export async function loadActivationSnapshot(crowi: Crowi): Promise<AuthorizationActivationState> {
  const state = await readActivationState(crowi);
  snapshots.set(crowi, state);
  return state;
}

/** The boot-time arms. Throws when the boot step has not run, so a missing snapshot never reads as "disabled". */
export function getActivationSnapshot(crowi: Crowi): AuthorizationActivationState {
  const state = snapshots.get(crowi);
  if (!state) throw new Error('authorization activation snapshot is not loaded: the activationState boot step has not run');
  return state;
}
