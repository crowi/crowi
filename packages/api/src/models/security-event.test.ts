import { Types } from 'mongoose';

import { crowi } from 'src/test/setup';

import * as securityEvent from './security-event';
import { appendSecurityEvent, listSecurityEvents, type SecurityEventInput } from './security-event';

describe('models/security-event', () => {
  const base = (userId: Types.ObjectId): SecurityEventInput => ({ kind: 'two_factor.admin_reset', userId, actorId: null, outcome: 'succeeded' });

  it('appends one row holding only the listed fields, newest first', async () => {
    const userId = new Types.ObjectId();
    await appendSecurityEvent(crowi, { ...base(userId), reason: 'lost phone', operationId: 'op-1', metadata: { source: 'operator' } });
    await appendSecurityEvent(crowi, { ...base(userId), kind: 'two_factor.disabled', password: 'hunter2' } as SecurityEventInput);

    const events = await listSecurityEvents(crowi, { userId, limit: 10 });

    expect(events.map((e) => e.kind)).toEqual(['two_factor.disabled', 'two_factor.admin_reset']);
    expect(events[1]).toMatchObject({ actorId: null, outcome: 'succeeded', reason: 'lost phone', operationId: 'op-1', metadata: { source: 'operator' } });
    expect(await listSecurityEvents(crowi, { userId, limit: 1 })).toHaveLength(1);
    const rows = await crowi.getMongo().connection.collection('securityevents').find({ userId }).toArray();
    expect(JSON.stringify(rows)).not.toContain('hunter2');
  });

  it.each([
    ['a metadata key outside the allow-list', { metadata: { code: '123456' } }],
    ['a metadata value outside the allow-list', { metadata: { factor: '123456' } }],
    ['a blank reason', { reason: '   ' }],
    ['a reason over 500 characters', { reason: 'a'.repeat(501) }],
  ])('rejects %s', async (_label, extra) => {
    const userId = new Types.ObjectId();
    await expect(appendSecurityEvent(crowi, { ...base(userId), ...extra } as SecurityEventInput)).rejects.toThrow(RangeError);
    expect(await listSecurityEvents(crowi, { userId, limit: 10 })).toEqual([]);
  });

  it('exports no way to update or delete a row', () => {
    expect(Object.keys(securityEvent).filter((name) => /update|delete|remove|model/i.test(name))).toEqual([]);
  });
});
