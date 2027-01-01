import { UPLOAD_ALLOWED_MIME, UPLOAD_MIME_ALIASES } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';
import { isUploadAllowedType } from './upload-policy';

describe('isUploadAllowedType', () => {
  it('accepts every other name of an allowed type', () => {
    for (const [alias, canonical] of UPLOAD_MIME_ALIASES) {
      expect(UPLOAD_ALLOWED_MIME).toContain(canonical);
      expect(isUploadAllowedType(new File(['x'], 'file', { type: alias }))).toBe(true);
    }
  });

  it('still refuses a type outside the list', () => {
    expect(isUploadAllowedType(new File(['x'], 'file', { type: 'application/x-msdownload' }))).toBe(false);
    expect(isUploadAllowedType(new File(['x'], 'file', { type: 'constructor' }))).toBe(false);
  });
});
