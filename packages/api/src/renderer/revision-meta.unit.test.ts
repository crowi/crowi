import { metadataToRevisionMeta } from './revision-meta';

describe('metadataToRevisionMeta', () => {
  it('keeps each of the six fields', () => {
    const metadata = {
      toc: [{ level: 1, text: 'Title', id: 'title' }],
      wikiLinks: [{ path: '/a', raw: '[[/a]]' }],
      mentions: [{ username: 'alice' }],
      codeBlockLanguages: ['ts'],
      rawSpaceLinks: ['/a b'],
      relativeLinks: ['./c'],
    } as unknown as Parameters<typeof metadataToRevisionMeta>[0];

    expect(metadataToRevisionMeta(metadata)).toEqual(metadata);
  });

  it('writes an empty array for every missing field', () => {
    expect(metadataToRevisionMeta({})).toEqual({
      toc: [],
      wikiLinks: [],
      mentions: [],
      codeBlockLanguages: [],
      rawSpaceLinks: [],
      relativeLinks: [],
    });
  });
});
