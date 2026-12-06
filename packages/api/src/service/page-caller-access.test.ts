import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { type CallerAccessCredential, type PageOperationEligibility, projectCallerAccess } from './page-caller-access';

const ALL_ELIGIBLE: PageOperationEligibility = {
  readContent: true,
  addComment: true,
  editContent: true,
  revertRevision: true,
  writeAttachments: true,
  changePolicy: true,
};

const credential = (kind: CallerAccessCredential['kind'], ...scopes: string[]): CallerAccessCredential => ({ kind, scopes: new Set(scopes) });
const project = (accountLevel: PagePermissionLevel, cred: CallerAccessCredential, eligibility: PageOperationEligibility = ALL_ELIGIBLE) =>
  projectCallerAccess({ accountLevel, credential: cred, eligibility });
const allowed = (access: ReturnType<typeof project>) =>
  Object.entries(access.operations)
    .filter(([, on]) => on)
    .map(([name]) => name)
    .sort();

describe('projectCallerAccess', () => {
  const web = credential('web', 'read', 'write');

  it('a Web session with manage may do all six operations', () => {
    const access = project('manage', web);
    expect(access).toMatchObject({ authorityMode: 'model', accountLevel: 'manage', effectiveLevel: 'manage' });
    expect(allowed(access)).toEqual(['addComment', 'changePolicy', 'editContent', 'readContent', 'revertRevision', 'writeAttachments']);
  });

  it('manage with only pages:read is read, whatever the account holds', () => {
    const access = project('manage', credential('pat', 'pages:read'));
    expect(access.accountLevel).toBe('manage');
    expect(access.effectiveLevel).toBe('read');
    expect(allowed(access)).toEqual(['readContent']);
  });

  it('edit with pages:read and comments:write is effective comment', () => {
    const access = project('edit', credential('oauth', 'pages:read', 'comments:write'));
    expect(access.effectiveLevel).toBe('comment');
    expect(allowed(access)).toEqual(['addComment', 'readContent']);
  });

  it('manage with pages:write is effective manage, but a token never changes a policy', () => {
    for (const kind of ['pat', 'oauth'] as const) {
      const access = project('manage', credential(kind, 'pages:write'));
      expect(access.effectiveLevel).toBe('manage');
      expect(access.operations.changePolicy).toBe(false);
      expect(allowed(access)).toEqual(['editContent', 'readContent', 'revertRevision']);
    }
  });

  it('pages:write alone does not give attachments or comments (resource scopes are independent)', () => {
    const access = project('edit', credential('pat', 'pages:write'));
    expect(access.operations.writeAttachments).toBe(false);
    expect(access.operations.addComment).toBe(false);
    expect(access.operations.editContent).toBe(true);
  });

  it('attachments:write opens attachments and implies reading attachments only', () => {
    const access = project('edit', credential('pat', 'attachments:write'));
    expect(allowed(access)).toEqual(['writeAttachments']);
    expect(access.effectiveLevel).toBe('none');
  });

  it('umbrella write covers every resource scope; umbrella read covers reads only', () => {
    expect(allowed(project('edit', credential('pat', 'write')))).toEqual(['addComment', 'editContent', 'readContent', 'revertRevision', 'writeAttachments']);
    expect(allowed(project('edit', credential('pat', 'read')))).toEqual(['readContent']);
  });

  it('an account level below an operation never allows it, whatever the scopes', () => {
    expect(allowed(project('read', web))).toEqual(['readContent']);
    expect(allowed(project('comment', web))).toEqual(['addComment', 'readContent']);
    expect(project('none', web).effectiveLevel).toBe('none');
    expect(allowed(project('none', web))).toEqual([]);
  });

  it('eligibility removes an operation even when level and scope allow it', () => {
    const access = project('manage', web, { ...ALL_ELIGIBLE, editContent: false, revertRevision: false, changePolicy: false });
    expect(allowed(access)).toEqual(['addComment', 'readContent', 'writeAttachments']);
    expect(access.effectiveLevel).toBe('manage');
  });

  it('a credential with no relevant scope gets nothing', () => {
    const access = project('manage', credential('pat', 'bookmarks:read'));
    expect(access.effectiveLevel).toBe('none');
    expect(allowed(access)).toEqual([]);
  });
});
