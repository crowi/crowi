import type { Profile } from './config';
import { authedFetch, CliError, EXIT } from './http';
import { isRevisionConflict } from './page-write';

const PROFILE: Profile = {
  alias: 'work',
  endpoint: 'https://wiki.example.com',
  tokens: { accessToken: 'access-1', refreshToken: 'refresh-1' },
};

const LINES_MESSAGE =
  'Someone is editing lines 11-14, 30 of revision 65a1b2c3d4e5f60718293a4b and has not saved, so nothing was written. ' +
  'Reading the page again does not show their edits. Send the change again without touching those lines or inserting between them, or wait until they save.';

describe('isRevisionConflict and the live edit conflict', () => {
  it('does not treat an overlap with unsaved typing as a stale revision, so --force does not retry it', () => {
    expect(isRevisionConflict(new CliError('overlap', { status: 409, apiCode: 'PAGE_LIVE_EDIT_CONFLICT' }))).toBe(false);
  });

  it('still treats a stale revision_id as one', () => {
    expect(isRevisionConflict(new CliError('Revision error.', { status: 409, apiCode: 'PAGE_REVISION_ERROR' }))).toBe(true);
  });
});

describe('a live edit conflict that names the lines to avoid', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('shows the lines in the error, exits with the conflict code, and is not retried by --force', async () => {
    const body = {
      error: {
        code: 'PAGE_LIVE_EDIT_CONFLICT',
        message: LINES_MESSAGE,
        details: {
          revisionId: '65a1b2c3d4e5f60718293a4b',
          avoidLines: [
            { start: 11, end: 14 },
            { start: 30, end: 30 },
          ],
          truncated: false,
        },
      },
    };
    global.fetch = jest.fn(async () => ({ ok: false, status: 409, text: async () => JSON.stringify(body) }) as Response) as unknown as typeof fetch;

    const err = await authedFetch(PROFILE, 'PUT', '/pages', { json: { page_id: 'p', body: 'x' } }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toBe(LINES_MESSAGE);
    expect((err as CliError).exitCode).toBe(EXIT.CONFLICT);
    expect(EXIT.CONFLICT).toBe(5);
    expect(isRevisionConflict(err)).toBe(false);
  });
});
