import { checkAttachmentUpload, resolveEffectiveUploadMimeFor, UPLOAD_EXT_TO_MIME } from './attachment-upload-policy';

describe('resolveEffectiveUploadMimeFor', () => {
  it.each(['', 'application/octet-stream'])('backfills an undeclared type %p from the extension', (declared) => {
    expect(resolveEffectiveUploadMimeFor('pixel.png', declared)).toBe('image/png');
    expect(resolveEffectiveUploadMimeFor('PIXEL.PNG', declared)).toBe(UPLOAD_EXT_TO_MIME.png);
  });

  it.each(['file.unknownext', 'file.constructor', 'noextension', 'trailing.', '.png'])('leaves %p as application/octet-stream', (name) => {
    expect(resolveEffectiveUploadMimeFor(name, '')).toBe('application/octet-stream');
  });

  it('keeps an explicitly declared type over the extension', () => {
    expect(resolveEffectiveUploadMimeFor('pixel.png', 'image/jpeg')).toBe('image/jpeg');
  });
});

describe('checkAttachmentUpload', () => {
  const MAX = 100;

  it('takes an already-resolved type as it is', () => {
    expect(checkAttachmentUpload({ effective: 'application/octet-stream' }, 1, MAX).effectiveMime).toBe('application/octet-stream');
  });

  it('refuses a type outside the allow-list', () => {
    expect(checkAttachmentUpload({ name: 'a.exe', declared: 'application/x-msdownload' }, 1, MAX)).toEqual({
      effectiveMime: 'application/x-msdownload',
      mimeAllowed: false,
      sizeAllowed: true,
    });
  });

  it.each([
    [0, true],
    [MAX - 1, true],
    [MAX, true],
    [MAX + 1, false],
  ])('judges a size of %i against the limit', (size, sizeAllowed) => {
    expect(checkAttachmentUpload({ name: 'a.png', declared: '' }, size, MAX)).toEqual({ effectiveMime: 'image/png', mimeAllowed: true, sizeAllowed });
  });

  it('reports a bad type and a bad size independently', () => {
    expect(checkAttachmentUpload({ effective: 'application/x-msdownload' }, MAX + 1, MAX)).toMatchObject({ mimeAllowed: false, sizeAllowed: false });
  });
});
