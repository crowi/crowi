/**
 * Unit test for the embedded artifact link notation. Run with `node --test` (built-in runner).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildEmbeddedArtifactHref, parseEmbeddedArtifactHref } from './embedded-artifact';

const ID = '507f1f77bcf86cd799439011';

describe('util/embedded-artifact', () => {
  it('round-trips build and parse', () => {
    assert.equal(buildEmbeddedArtifactHref(ID), `/api/attachments/${ID}#crowi-artifact`);
    assert.deepEqual(parseEmbeddedArtifactHref(buildEmbeddedArtifactHref(ID)), { attachmentId: ID });
  });

  it('accepts only the exact notation', () => {
    for (const href of [
      undefined,
      '',
      `/api/attachments/${ID}`,
      `/api/attachments/${ID.toUpperCase()}#crowi-artifact`,
      `/api/attachments/${ID.slice(1)}#crowi-artifact`,
      `/api/attachments/${ID}/original#crowi-artifact`,
      `/api/attachments/${ID}?download=1#crowi-artifact`,
      `/api/attachments/${ID}#crowi-artifacts`,
      `/api/attachments/${ID}#other`,
      `https://wiki.example.com/api/attachments/${ID}#crowi-artifact`,
      `/api/v2/attachments/${ID}#crowi-artifact`,
      `/files/${ID}#crowi-artifact`,
      ` /api/attachments/${ID}#crowi-artifact`,
      `/api/attachments/${ID}#crowi-artifact\n`,
    ]) {
      assert.equal(parseEmbeddedArtifactHref(href), null, `expected ${JSON.stringify(href)} rejected`);
    }
  });
});
