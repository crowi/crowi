import type { AccessChangeDiff, NotificationAccessChange } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type AccessChangePlanDocument, readAccessChangePlans } from 'src/models/access-change-plan';
import { readPrimaryServerTime } from 'src/models/authorization-operation';
import { createLogger } from 'src/util/logger';
import { snapshotOfEvidence } from '../page-authorization';
import { authorizePageRead } from '../page-authorization-read';
import { readPlanCommand } from './access-change-execution';
import { isPageCommand, projectedState } from './access-change-plans';
import { readPrincipalNames } from './active-roles';
import { loadLivePageEvidence } from './inherited-from';

/**
 * The in-wiki notification of a stored proposal: one row for the proposer, described at read time from the plan and
 * from what the reader may see now. Nothing here fails a proposal, an approval or the notification list.
 */

// Only the plan id and the error's name: a message or a name could carry a path or a person.
const warnFailure = (what: string, planId: Types.ObjectId | null, err: unknown): void => {
  createLogger('crowi:authorization:access-change-notification').warn(what, {
    ...(planId ? { planId: planId.toString() } : {}),
    errorName: err instanceof Error ? err.name : typeof err,
  });
};

/** Only the call that stored the plan makes this, so a proposal has at most one row; a failure is not retried. */
export async function createProposalNotification(crowi: Crowi, plan: Pick<AccessChangePlanDocument, '_id' | 'proposerId' | 'createdAt'>): Promise<void> {
  try {
    await crowi.model('Notification').createForAccessChange({ user: plan.proposerId, planId: plan._id, createdAt: plan.createdAt });
  } catch (err) {
    warnFailure('the notification of a proposal could not be created', plan._id, err);
  }
}

/** Tell the proposer's open clients that the state of a proposal changed. */
export function touchProposalNotification(crowi: Crowi, plan: Pick<AccessChangePlanDocument, 'proposerId'>): void {
  crowi.event('Notification').emit('update', plan.proposerId);
}

export interface ProposalNotificationReader {
  userId: Types.ObjectId;
  /** An active admin, who may see the names of Roles and members. */
  admin: boolean;
}

type ProposalNames = Pick<NotificationAccessChange, 'path' | 'roleName' | 'userName' | 'userDeleted'>;

const HIDDEN_NAMES: ProposalNames = { path: null, roleName: null, userName: null, userDeleted: false };

async function readProposalNames(crowi: Crowi, reader: ProposalNotificationReader, plan: AccessChangePlanDocument): Promise<ProposalNames> {
  const command = readPlanCommand(plan);
  if (isPageCommand(command)) {
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(command.pageId));
    const readable = !!page && (await authorizePageRead(crowi, snapshotOfEvidence(page), reader.userId, 'read')) === 'allow';
    return readable && page ? { ...HIDDEN_NAMES, path: page.path } : HIDDEN_NAMES;
  }
  if (!reader.admin) return HIDDEN_NAMES;

  const diff = plan.diff as unknown as AccessChangeDiff;
  if (diff.kind === 'role') {
    const attributes = command.kind === 'role.create' ? diff.attributes.after : diff.attributes.before;
    return { ...HIDDEN_NAMES, roleName: attributes?.displayName ?? null };
  }
  if (diff.kind !== 'membership') return HIDDEN_NAMES;
  const names = await readPrincipalNames(crowi, [
    { principalType: 'role', principalId: diff.roleId },
    { principalType: 'user', principalId: diff.userId },
  ]);
  if (!names) return HIDDEN_NAMES;
  const user = names.userNames[diff.userId];
  const deleted = !!user && 'deleted' in user && user.deleted === true;
  return {
    path: null,
    roleName: names.roleNames[diff.roleId] ?? null,
    userName: user && !deleted ? user.name || user.username || null : null,
    userDeleted: deleted,
  };
}

/** What each proposal row of a response says, by plan id. A plan that could not be read at all is left out. */
export async function readProposalNotificationViews(
  crowi: Crowi,
  reader: ProposalNotificationReader,
  planIds: readonly Types.ObjectId[],
): Promise<ReadonlyMap<string, NotificationAccessChange>> {
  const views = new Map<string, NotificationAccessChange>();
  if (planIds.length === 0) return views;
  let plans: AccessChangePlanDocument[];
  let now: Date;
  try {
    plans = await readAccessChangePlans(crowi, planIds);
    now = await readPrimaryServerTime(crowi);
  } catch (err) {
    warnFailure('the proposals of notifications could not be read', null, err);
    return views;
  }
  // One after another: a page of notifications is small and each name takes authorization reads.
  for (const plan of plans) {
    try {
      const planId = plan._id.toString();
      const view = { planId, kind: readPlanCommand(plan).kind, state: projectedState(plan, now), expiresAt: plan.expiresAt.toISOString() };
      let names = HIDDEN_NAMES;
      try {
        names = await readProposalNames(crowi, reader, plan);
      } catch (err) {
        warnFailure('the names of a proposal notification could not be resolved', plan._id, err);
      }
      views.set(planId, { ...view, ...names });
    } catch (err) {
      warnFailure('a proposal notification could not be described', plan._id, err);
    }
  }
  return views;
}
