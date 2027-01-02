import Debug from 'debug';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { ProtectedPageWriteConflictError } from 'src/service/page-access/protected-page-write';
import { drainUserActivation } from 'src/services/auth-registration';
import { collectionOf, deletePageRowAfterPrepareRevision, insertRawPage, makeUser, newId } from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi, Fixture } from 'src/test/setup';
import UserEvent from './user';

/**
 * The activation listener prepares a user's home Page through the activation's durable marker and never lets a
 * failure there reach the activation itself: the outcome is recorded on the marker for a later retry.
 */
describe('events/user — onActivated user page creation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Debug.disable();
  });

  it('records a user page seed conflict on the activation marker instead of failing the activation', async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const UserActivation = crowi.model('UserActivation');
    const [user] = await Fixture.generate('User', [{ name: 'Event Page Tester', username: 'event-page-tester', email: 'event-page-tester@example.com' }]);
    const userPagePath = Page.getUserPagePath(user);
    // The user Page is created, then removed before its first revision is pointed at.
    deletePageRowAfterPrepareRevision(crowi);
    Debug.enable('crowi:events:user');
    const log = jest.spyOn(Debug, 'log').mockImplementation(() => undefined);

    // The activation completes; the failure stays on the marker, pending a retry.
    await expect(new UserEvent(crowi).onActivated(user)).resolves.toBeUndefined();
    const logged = log.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('user home page not ready');
    expect(logged).not.toContain(ProtectedPageWriteConflictError.name);
    const marker = await UserActivation.findOne({ userId: user._id });
    expect({ status: marker?.status, home: marker?.homeState, code: marker?.homeCode }).toEqual({
      status: 'pending',
      home: 'pending',
      code: 'home-create-failed',
    });
    expect(await Page.countDocuments({ path: userPagePath })).toBe(0);
    expect(await Revision.countDocuments({ path: userPagePath })).toBe(1);
    await Revision.deleteMany({ path: userPagePath });
  });
});

describe('events/user — the activation marker and the home Page (S-1 / AC-18)', () => {
  const User = () => crowi.model('User');
  const UserActivation = () => crowi.model('UserActivation');
  const users = () => collectionOf('users');

  afterEach(async () => {
    jest.restoreAllMocks();
    await crowi.drainSideEffects();
    await resetArmsForTest();
  });

  /** Record, at the moment the marker is ensured, what the account looked like on the primary. */
  function watchMarker(): { seen: (number | 'absent')[] } {
    const seen: (number | 'absent')[] = [];
    const first = new Set<string>();
    const actual = UserActivation().ensurePendingMarker.bind(UserActivation());
    jest.spyOn(UserActivation(), 'ensurePendingMarker').mockImplementation(async (userId) => {
      // The activation listener ensures it again afterwards (idempotently); the first call is the one that counts.
      if (!first.has(String(userId))) {
        first.add(String(userId));
        const row = await users().findOne({ _id: new Types.ObjectId(String(userId)) });
        seen.push(row ? (row.status as number) : 'absent');
      }
      return actual(userId);
    });
    return { seen };
  }

  const callback = <T>(run: (done: (err: Error | null, value: T) => void) => void): Promise<T> =>
    new Promise((resolve, reject) => run((err, value) => (err ? reject(err) : resolve(value))));

  it('records the marker before the account is saved ACTIVE, from an administrator activation, an accepted invitation and an open registration', async () => {
    const watched = watchMarker();

    const registered = await makeUser(crowi, { status: User().STATUS_REGISTERED });
    const approved = await User().findById(registered._id);
    await callback<unknown>((done) => approved?.statusActivate(done));

    const invited = await makeUser(crowi, { status: User().STATUS_INVITED });
    const invitee = await User().findById(invited._id);
    await callback<unknown>((done) => invitee?.activateInvitedUser(`inv${Date.now()}`, 'Invited', 'password1234', done));

    const tag = `${Date.now()}`;
    const created = await callback<{ _id: Types.ObjectId; status: number }>((done) =>
      User().createUserByEmailAndPassword('Open', `open${tag}`, `open${tag}@example.com`, 'password1234', 'en', done),
    );
    expect(created.status).toBe(User().STATUS_ACTIVE);

    // Each marker was ensured while the account was not yet stored as active (or not stored at all).
    expect(watched.seen).toEqual([User().STATUS_REGISTERED, User().STATUS_INVITED, 'absent']);
    for (const id of [registered._id, invited._id, created._id]) expect(await UserActivation().countDocuments({ userId: id })).toBe(1);
  });

  it('the conditional activations record the marker before the account is stored ACTIVE', async () => {
    const watched = watchMarker();
    const registered = await makeUser(crowi, { status: User().STATUS_REGISTERED });
    await users().updateOne({ _id: registered._id }, { $set: { emailConfirmedAt: null } });
    const invited = await makeUser(crowi, { status: User().STATUS_INVITED });
    const stored = (await users().findOne({ _id: registered._id }))!;

    await User().activateRegisteredUser({ userId: String(registered._id), email: stored.email as string, activationGeneration: 0 }, new Date());
    await User().acceptInvitedUser({ userId: invited._id, username: `acc${Date.now()}`, name: 'Accepted', passwordHash: 'hash' }, new Date());

    expect(watched.seen).toEqual([User().STATUS_REGISTERED, User().STATUS_INVITED]);
    for (const id of [registered._id, invited._id]) expect(await UserActivation().countDocuments({ userId: id })).toBe(1);
  });

  it('an activation whose home creation failed is completed by an administrator retry', async () => {
    const Page = crowi.model('Page');
    const [user] = await Fixture.generate('User', [{ name: 'Retry Home', username: 'retry-home-user', email: 'retry-home-user@example.com' }]);
    const fault = deletePageRowAfterPrepareRevision(crowi);
    await new UserEvent(crowi).onActivated(user);
    fault.restore();
    expect((await UserActivation().findOne({ userId: user._id }))?.homeState).toBe('pending');

    expect(await drainUserActivation(crowi, user._id)).toEqual({ state: 'done' });
    expect(await Page.countDocuments({ path: Page.getUserPagePath(user) })).toBe(1);
    expect(await UserActivation().findOne({ userId: user._id })).toMatchObject({ status: 'done', homeState: 'done' });
  });

  describe('under page-marker-producers', () => {
    beforeEach(async () => {
      await enableArmsForTest('page-marker-producers');
    });

    async function activatedWithHome(tag: string, home: (path: string, owner: Types.ObjectId) => Promise<Types.ObjectId>) {
      const user = (await User().findById((await makeUser(crowi))._id)) as UserDocument;
      const owner = await makeUser(crowi);
      const path = crowi.model('Page').getUserPagePath(user);
      const homeId = await home(path, owner._id);
      await new UserEvent(crowi).onActivated(user);
      const marker = await UserActivation().findOne({ userId: user._id });
      return { user, path, homeId, marker, tag };
    }

    it('keeps a readable home that already exists as it is: done, never renamed', async () => {
      const { path, homeId, marker } = await activatedWithHome('manual', (homePath, owner) =>
        insertRawPage({ path: homePath, status: 'published', grant: 1, redirectTo: null, creator: owner, revision: newId() }),
      );
      expect(marker).toMatchObject({ status: 'done', homeState: 'done' });
      const rows = await collectionOf('pages')
        .find({ path: { $regex: `^${path}` } })
        .toArray();
      expect(rows.map((row) => [String(row._id), row.path])).toEqual([[String(homeId), path]]);
    });

    it.each([
      ['a redirect stub', { redirectTo: '/elsewhere', revision: newId() }],
      ['a Page the user cannot read', { grant: 4, revision: newId() }],
      ['an unseeded row', { revision: null }],
    ])('blocks on %s at the home path, never reporting the home ready', async (_label, fields) => {
      const { path, homeId, marker } = await activatedWithHome('blocked', (homePath, owner) =>
        insertRawPage({ path: homePath, status: 'published', grant: 1, redirectTo: null, creator: owner, grantedUsers: [owner], ...fields }),
      );
      expect(marker).toMatchObject({ status: 'pending', homeState: 'blocked', homeCode: 'HOME_PATH_OCCUPIED' });
      const rows = await collectionOf('pages')
        .find({ path: { $regex: `^${path}` } })
        .toArray();
      expect(rows.map((row) => String(row._id))).toEqual([String(homeId)]);
    });
  });
});
