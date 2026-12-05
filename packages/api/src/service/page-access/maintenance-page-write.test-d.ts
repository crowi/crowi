/**
 * The maintenance helper commits both kinds: the event-emitting rewrite names the revision its body was derived
 * from, the quiet rewrite names the author of its Revision. Neither can switch its effects off.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  commitMaintenancePageRevision,
  type EventEmittingMaintenanceInput,
  type MaintenancePageRevisionInput,
  type QuietMaintenanceInput,
} from './maintenance-page-write';

declare const crowi: Crowi;
declare const pageId: Types.ObjectId;
declare const sourceRevisionId: Types.ObjectId;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

// Both kinds commit, each naming what its body was derived from or who authors it, and neither can drop its effects

export type CompleteUnion = Expect<Equal<MaintenancePageRevisionInput, EventEmittingMaintenanceInput | QuietMaintenanceInput>>;

const quiet: QuietMaintenanceInput = { effects: 'quiet', pageId, deriveCurrentBody: (body) => body, actorId: pageId };
const eventEmitting: EventEmittingMaintenanceInput = { effects: 'event-emitting', pageId, sourceRevisionId, newBody: 'body' };
export const union: MaintenancePageRevisionInput[] = [quiet, eventEmitting];

commitMaintenancePageRevision(crowi, eventEmitting);
commitMaintenancePageRevision(crowi, quiet);
commitMaintenancePageRevision(crowi, union[0]);
// @ts-expect-error the quiet kind names the author of its Revision
export const quietWithoutActor: QuietMaintenanceInput = { effects: 'quiet', pageId, deriveCurrentBody: (body) => body };
// @ts-expect-error the event-emitting kind names the revision its body came from
export const eventWithoutSource: EventEmittingMaintenanceInput = { effects: 'event-emitting', pageId, newBody: 'body' };
// @ts-expect-error the effect kind cannot be switched off by the caller
commitMaintenancePageRevision(crowi, { ...eventEmitting, effects: 'none' });

/** The assertions above, gathered under the name the implementation map gives them. */
export type MaintenancePageWriteTypeAssertions = [CompleteUnion];
