import { createPageAccessRevoker } from '../access-revocation';

interface FakeConnection {
  context: { userId?: string };
  closed: { code: number; reason: string } | null;
  close(event?: { code: number; reason: string }): void;
}

const connection = (userId?: string): FakeConnection => {
  const conn: FakeConnection = {
    context: userId === undefined ? {} : { userId },
    closed: null,
    close(event) {
      conn.closed = event ?? { code: 0, reason: '' };
    },
  };
  return conn;
};

const instanceWith = (docs: Record<string, FakeConnection[]>) => ({
  documents: {
    get(name: string) {
      const conns = docs[name];
      return conns ? { getConnections: () => conns } : undefined;
    },
    keys: () => Object.keys(docs),
  },
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('createPageAccessRevoker', () => {
  test('closes only the connections whose user can no longer access the page', async () => {
    const keeper = connection('owner');
    const revoked = connection('revoked');
    const revokedSecondTab = connection('revoked');
    const canAccessPage = jest.fn(async (_pageId: string, userId: string) => userId === 'owner');
    const revoker = createPageAccessRevoker({ instance: instanceWith({ p1: [keeper, revoked, revokedSecondTab] }), canAccessPage });

    await revoker.revokeLostAccess('p1');

    expect(keeper.closed).toBeNull();
    expect(revoked.closed).toEqual({ code: 4403, reason: 'Forbidden' });
    expect(revokedSecondTab.closed).toEqual({ code: 4403, reason: 'Forbidden' });
    // One access check per user per pass, not per connection.
    expect(canAccessPage).toHaveBeenCalledTimes(2);
    expect(canAccessPage).toHaveBeenCalledWith('p1', 'revoked');
  });

  test('the periodic sweep reaches every live document, including connections no grant change in this process announced', async () => {
    const onP1 = connection('revoked');
    const onP2 = connection('revoked');
    const keeper = connection('owner');
    let tick: (() => void) | null = null;
    const cancel = jest.fn();
    const revoker = createPageAccessRevoker({
      instance: instanceWith({ p1: [onP1, keeper], p2: [onP2] }),
      canAccessPage: async (_pageId, userId) => userId === 'owner',
      every: (fn, ms) => {
        expect(ms).toBe(10_000);
        tick = fn;
        return cancel;
      },
    });

    revoker.start();
    revoker.start();
    expect(tick).not.toBeNull();
    (tick as unknown as () => void)();
    await flush();

    expect(onP1.closed).toEqual({ code: 4403, reason: 'Forbidden' });
    expect(onP2.closed).toEqual({ code: 4403, reason: 'Forbidden' });
    expect(keeper.closed).toBeNull();

    revoker.stop();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('fails closed: a connection with no user, or whose access check throws, is closed', async () => {
    const anonymous = connection();
    const erroring = connection('erroring');
    const revoker = createPageAccessRevoker({
      instance: instanceWith({ p1: [anonymous, erroring] }),
      canAccessPage: async () => {
        throw new Error('db down');
      },
    });

    await expect(revoker.revokeLostAccess('p1')).resolves.toBeUndefined();
    expect(anonymous.closed).not.toBeNull();
    expect(erroring.closed).not.toBeNull();
  });

  test('a page with no live document is a no-op', async () => {
    const canAccessPage = jest.fn(async () => false);
    const revoker = createPageAccessRevoker({ instance: instanceWith({}), canAccessPage });
    await expect(revoker.revokeLostAccess('p1')).resolves.toBeUndefined();
    expect(canAccessPage).not.toHaveBeenCalled();
  });
});
