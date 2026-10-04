import Debug from 'debug';
import { ProtectedPageWriteConflictError } from 'src/service/page-access/protected-page-write';
import { deletePageRowAfterPrepareRevision } from 'src/test/authorization-fixtures';
import { crowi, Fixture } from 'src/test/setup';
import UserEvent from './user';

/**
 * The legacy activation listener creates a user's wiki page and never lets a failure there reach the
 * activation itself: the error is written to the debug log and dropped.
 */
describe('events/user — onActivated user page creation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Debug.disable();
  });

  it('swallows a user page seed conflict after debug logging', async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const [user] = await Fixture.generate('User', [{ name: 'Event Page Tester', username: 'event-page-tester', email: 'event-page-tester@example.com' }]);
    const userPagePath = Page.getUserPagePath(user);
    // The user Page is created, then removed before its first revision is pointed at.
    deletePageRowAfterPrepareRevision(crowi);
    Debug.enable('crowi:events:user');
    const log = jest.spyOn(Debug, 'log').mockImplementation(() => undefined);

    // The activation completes; the failure is only logged.
    await expect(new UserEvent(crowi).onActivated(user)).resolves.toBeUndefined();
    const logged = log.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('Failed to create user page');
    expect(logged).toContain(ProtectedPageWriteConflictError.name);
    expect(await Page.countDocuments({ path: userPagePath })).toBe(0);
    expect(await Revision.countDocuments({ path: userPagePath })).toBe(1);
    await Revision.deleteMany({ path: userPagePath });
  });
});
