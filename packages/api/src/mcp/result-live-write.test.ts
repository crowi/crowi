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
