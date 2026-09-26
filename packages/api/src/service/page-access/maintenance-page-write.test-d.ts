/**
 * The maintenance helper commits only the event-emitting kind in this release. The quiet kind is part of
 * the exported input union, so its shape is fixed now, but it cannot be handed to the commit function.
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

// Case: rejects quiet input at the phase one commit helper while exporting the complete union

export type CompleteUnion = Expect<Equal<MaintenancePageRevisionInput, EventEmittingMaintenanceInput | QuietMaintenanceInput>>;

const quiet: QuietMaintenanceInput = { effects: 'quiet', pageId, deriveCurrentBody: (body) => body };
const eventEmitting: EventEmittingMaintenanceInput = { effects: 'event-emitting', pageId, sourceRevisionId, newBody: 'body' };
export const union: MaintenancePageRevisionInput[] = [quiet, eventEmitting];

commitMaintenancePageRevision(crowi, eventEmitting);
// @ts-expect-error the quiet kind cannot be committed in this release
commitMaintenancePageRevision(crowi, quiet);
// @ts-expect-error the union as a whole is not accepted either
commitMaintenancePageRevision(crowi, union[0]);
// @ts-expect-error the effect kind cannot be switched off by the caller
commitMaintenancePageRevision(crowi, { ...eventEmitting, effects: 'none' });

/** The assertions above, gathered under the name the implementation map gives them. */
export type MaintenancePageWriteTypeAssertions = [CompleteUnion];
