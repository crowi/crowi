/**
 * The marker-pinned history predicate is a declared shape only: it needs the operation id, the fence and
 * the generation N + 1, it is exclusive with the ordinary "no marker" predicate, and nothing in this
 * release can run it — the history command runner takes neither the contract nor a fence.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type MarkerPinnedPageEventCommandContract,
  type MarkerPinnedPageEventExpected,
  type PageEventCommandInput,
  runPageEventCommand,
} from 'src/service/page-history/page-event-command';
import { type AccessFence, clearPageAccessTransition, type PageTransitionKind } from './page-transition';

declare const crowi: Crowi;
declare const operationId: Types.ObjectId;
declare const input: PageEventCommandInput;
declare const fence: AccessFence;
declare const contract: MarkerPinnedPageEventCommandContract;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

// Case: the marker pinned event predicate names the marker's operation, fence, kind and generation; the runner takes it as `marker`

export const pinned: MarkerPinnedPageEventExpected = {
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.fence': 'f'.repeat(64),
  'accessPolicyTransition.kind': 'visibility',
  accessGeneration: 3,
};

// @ts-expect-error the generation N + 1 is part of the predicate
export const noGeneration: MarkerPinnedPageEventExpected = {
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.fence': 'f'.repeat(64),
  'accessPolicyTransition.kind': 'visibility',
};
// @ts-expect-error the kind is part of the predicate
export const noKind: MarkerPinnedPageEventExpected = {
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.fence': 'f',
  accessGeneration: 3,
};
// @ts-expect-error the fence is part of the predicate
export const noFence: MarkerPinnedPageEventExpected = {
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.kind': 'visibility',
  accessGeneration: 3,
};
export const exclusive: MarkerPinnedPageEventExpected = {
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.fence': 'f'.repeat(64),
  'accessPolicyTransition.kind': 'visibility',
  accessGeneration: 3,
  // @ts-expect-error exclusive with the ordinary accessPolicyTransition: null predicate
  accessPolicyTransition: null,
};

export type ContractSurface = Expect<Equal<keyof MarkerPinnedPageEventCommandContract, 'expected' | 'plan'>>;

// The runner's marker-aware form is the optional `marker` predicate on its input, and nothing else.
export type MarkerInInput = Expect<Equal<HasKey<PageEventCommandInput, 'marker'>, true>>;
export type NoOtherMarkerForm = Expect<Equal<HasKey<PageEventCommandInput, 'expected' | 'fence' | 'markerPinned' | 'accessFence' | 'operation'>, false>>;
export const markerInput: PageEventCommandInput['marker'] = pinned;
// @ts-expect-error no history-operation AccessFence overload
runPageEventCommand(crowi, input, fence);
// @ts-expect-error no marker-pinned contract overload
runPageEventCommand(crowi, contract);

// The clear helper the marker-pinned command will share is the only one, and takes the kinds of this module.
export const kinds: PageTransitionKind[] = ['pointer', 'lifecycle', 'hierarchy', 'visibility'];
// @ts-expect-error policy and actor operations have no Page marker kind
export const notAKind: PageTransitionKind = 'policy';
export const clear = clearPageAccessTransition;

/** The assertions above, gathered under the name the implementation map gives them. */
export type PageTransitionTypeAssertions = [ContractSurface, MarkerInInput, NoOtherMarkerForm];
