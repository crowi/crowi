import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { attachmentMediaKind, buildAttachmentMediaMarkdown, parseAttachmentMediaHref } from './attachment-media';

const ID = '0123456789abcdef01234567';

describe('attachmentMediaKind', () => {
  it('maps the four playable formats', () => {
    assert.equal(attachmentMediaKind('audio/mpeg'), 'audio');
    assert.equal(attachmentMediaKind('audio/wav'), 'audio');
    assert.equal(attachmentMediaKind('video/mp4'), 'video');
    assert.equal(attachmentMediaKind('video/webm'), 'video');
  });

  it('ignores case and parameters', () => {
    assert.equal(attachmentMediaKind('Video/MP4'), 'video');
    assert.equal(attachmentMediaKind('audio/mpeg; charset=binary'), 'audio');
  });

  it('leaves every other format alone', () => {
    for (const format of ['video/quicktime', 'audio/ogg', 'image/png', 'application/pdf', '']) assert.equal(attachmentMediaKind(format), null);
  });
});

describe('buildAttachmentMediaMarkdown', () => {
  it('writes the embed notation', () => {
    assert.equal(buildAttachmentMediaMarkdown('audio', `/api/attachments/${ID}`), `@[audio](/api/attachments/${ID})`);
  });
});

describe('parseAttachmentMediaHref', () => {
  it('accepts the attachment URL with or without /original', () => {
    assert.deepEqual(parseAttachmentMediaHref(`/api/attachments/${ID}`), { attachmentId: ID });
    assert.deepEqual(parseAttachmentMediaHref(`/api/attachments/${ID}/original`), { attachmentId: ID });
  });

  it('refuses every other URL', () => {
    const refused = [
      undefined,
      `https://example.com/api/attachments/${ID}`,
      `//example.com/api/attachments/${ID}`,
      `/api/attachments/${ID}?x=1`,
      `/api/attachments/${ID}#t`,
      `/api/attachments/${ID}/extra`,
      `/api/attachments/${ID.toUpperCase()}`,
      `/api/attachments/${ID.slice(1)}`,
      `/api/v2/attachments/${ID}`,
      `/files/${ID}`,
    ];
    for (const href of refused) assert.equal(parseAttachmentMediaHref(href), null, String(href));
  });
});
