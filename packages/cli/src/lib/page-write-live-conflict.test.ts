import { CliError } from './http';
import { isRevisionConflict } from './page-write';

describe('isRevisionConflict and the live edit conflict', () => {
  it('does not treat an overlap with unsaved typing as a stale revision, so --force does not retry it', () => {
    expect(isRevisionConflict(new CliError('overlap', { status: 409, apiCode: 'PAGE_LIVE_EDIT_CONFLICT' }))).toBe(false);
  });

  it('still treats a stale revision_id as one', () => {
    expect(isRevisionConflict(new CliError('Revision error.', { status: 409, apiCode: 'PAGE_REVISION_ERROR' }))).toBe(true);
  });
});
