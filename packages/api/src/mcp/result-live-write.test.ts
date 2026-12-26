import { ApiToolError } from './dispatch';
import { errorResult } from './result';

/** The two failures of a write over a document being edited reach the model with their code, so it can recover. */
describe('errorResult for a live write', () => {
  it.each([
    [409, 'PAGE_LIVE_EDIT_CONFLICT', 'Read the page again and retry.'],
    [503, 'PAGE_LIVE_WRITE_NOT_SAVED', 'Send the same request again.'],
  ])('maps %d %s to an error naming the code and the message', (status, code, message) => {
    const result = errorResult(new ApiToolError(status, { error: { code, message } }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error (${code}): ${message}`);
    expect(result.structuredContent).toEqual({ status, error: { code, message } });
  });
});

describe('errorResult for a live edit conflict that names lines', () => {
  it('carries the lines to avoid in the text and the structured message, and nothing else from the body', () => {
    const message =
      'Someone is editing lines 3-5, 9 of revision 65a1b2c3d4e5f60718293a4b and has not saved, so nothing was written. ' +
      'Reading the page again does not show their edits. Send the change again without touching those lines or inserting between them, or wait until they save.';
    const body = {
      error: {
        code: 'PAGE_LIVE_EDIT_CONFLICT',
        message,
        details: {
          revisionId: '65a1b2c3d4e5f60718293a4b',
          avoidLines: [
            { start: 3, end: 5 },
            { start: 9, end: 9 },
          ],
          truncated: false,
        },
      },
    };

    const result = errorResult(new ApiToolError(409, body));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error (PAGE_LIVE_EDIT_CONFLICT): ${message}`);
    expect(result.content[0].text).toContain('lines 3-5, 9 of revision 65a1b2c3d4e5f60718293a4b');
    expect(result.structuredContent).toEqual({ status: 409, error: { code: 'PAGE_LIVE_EDIT_CONFLICT', message } });
  });
});
