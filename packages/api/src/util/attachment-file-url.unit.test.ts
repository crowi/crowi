import { extractAttachmentId } from '@crowi/api-contract';
import { attachmentFileUrl } from './attachment-file-url';

describe('attachmentFileUrl', () => {
  it('builds the stream route URL, which reads back as the same attachment id', () => {
    const id = '0123456789abcdef01234567';

    expect(attachmentFileUrl(id)).toBe(`/api/attachments/${id}`);
    expect(extractAttachmentId(attachmentFileUrl(id))).toBe(id);
  });
});
