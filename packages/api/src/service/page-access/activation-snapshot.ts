import type Crowi from 'src/crowi';
import type { AuthorizationActivationState } from 'src/models/authorization-activation-state';

// The boot-time arms, kept apart from the rest of the activation module so a Revision reader or a Page creator can
// require the snapshot without importing the closure checks (and, through them, the Page model it is part of).
const snapshots = new WeakMap<Crowi, AuthorizationActivationState>();

export function setActivationSnapshot(crowi: Crowi, state: AuthorizationActivationState): void {
  snapshots.set(crowi, state);
}

/** The boot-time arms. Throws when the boot step has not run, so a missing snapshot never reads as "disabled". */
export function getActivationSnapshot(crowi: Crowi): AuthorizationActivationState {
  const state = snapshots.get(crowi);
  if (!state) throw new Error('authorization activation snapshot is not loaded: the activationState boot step has not run');
  return state;
}
