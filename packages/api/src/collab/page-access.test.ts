import { crowi, Fixture, randomUsername } from 'src/test/setup';
import { createCollabPageAccessCheck } from './page-access';

describe('createCollabPageAccessCheck', () => {
  let Page;
  let owner;
  let guest;

  beforeAll(async () => {
    Page = crowi.model('Page');
    [owner, guest] = await Fixture.generate('User', [
      { name: 'Collab Access Owner', username: randomUsername(), email: `cao-${Date.now()}@example.com` },
      { name: 'Collab Access Guest', username: randomUsername(), email: `cag-${Date.now()}@example.com` },
    ]);
  });

  const canAccessPage = () => createCollabPageAccessCheck(crowi);

  test('a user who was granted the page loses access once the owner narrows the grant', async () => {
    const [page] = await Fixture.generate('Page', [
      { path: `/collab-access/revoke-${Date.now()}`, grant: Page.GRANT_RESTRICTED, creator: owner, grantedUsers: [owner, guest] },
    ]);
    const check = canAccessPage();
    await expect(check(String(page._id), String(guest._id))).resolves.toBe(true);

    await Page.updateGrant(page, Page.GRANT_OWNER, owner);

    await expect(check(String(page._id), String(guest._id))).resolves.toBe(false);
    await expect(check(String(page._id), String(owner._id))).resolves.toBe(true);
  });

  test('a draft is accessible to its author only', async () => {
    const [page] = await Fixture.generate('Page', [
      { path: `/collab-access/draft-${Date.now()}`, grant: Page.GRANT_PUBLIC, status: 'draft', creator: owner, grantedUsers: [] },
    ]);
    const check = canAccessPage();
    await expect(check(String(page._id), String(owner._id))).resolves.toBe(true);
    await expect(check(String(page._id), String(guest._id))).resolves.toBe(false);
  });

  test('a malformed id or a missing page is denied', async () => {
    const check = canAccessPage();
    await expect(check('not-an-id', String(guest._id))).resolves.toBe(false);
    await expect(check('0123456789abcdef01234567', 'not-an-id')).resolves.toBe(false);
    await expect(check('0123456789abcdef01234567', String(guest._id))).resolves.toBe(false);
  });

  test('changing the grant asks the live collab session to drop users who lost access', async () => {
    const [page] = await Fixture.generate('Page', [
      { path: `/collab-access/drop-${Date.now()}`, grant: Page.GRANT_RESTRICTED, creator: owner, grantedUsers: [owner, guest] },
    ]);
    const revokeLostAccess = jest.fn(async () => undefined);
    const previous = crowi.collabAttachment;
    crowi.collabAttachment = { revokeLostAccess } as unknown as typeof crowi.collabAttachment;
    try {
      await Page.updateGrant(page, Page.GRANT_OWNER, owner);
    } finally {
      crowi.collabAttachment = previous;
    }
    expect(revokeLostAccess).toHaveBeenCalledWith(String(page._id));
  });
});
