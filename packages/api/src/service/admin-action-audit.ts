import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type AppendAuthorizationAuditEventInput, appendAuthorizationAuditEvent } from 'src/models/authorization-audit-event';

type AdminActionAuditInput = Pick<AppendAuthorizationAuditEventInput, 'actorId' | 'target' | 'detail'> & {
  kind: 'user.password-reset' | 'user.identity-unlink' | 'user.email-change' | 'page-creation.cancel';
};

/**
 * Record one administrator action that has no resumable authorization operation behind it. Every call gets a
 * fresh operation id, so repeating the action records it again. A failure to write throws.
 */
export async function appendAdminActionAudit(crowi: Crowi, input: AdminActionAuditInput): Promise<void> {
  await appendAuthorizationAuditEvent(crowi, {
    ...input,
    operationId: new Types.ObjectId().toHexString(),
    at: new Date(),
    outcome: 'succeeded',
  });
}
