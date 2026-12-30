import { credentialUrlRanges, urlCarriesCredential } from './url-credentials';

describe('urlCarriesCredential', () => {
  test.each([
    'https://user:pw@example.com/a',
    'https://user@example.com/a',
    '//user@example.com/a',
    '\\\\user@example.com\\a',
    '///user@example.com/a',
    'https:user@example.com/a',
    'https://exa\tmple.com\n@evil.example/a',
    ' \u0001https://u:p@example.com',
    'https://example.com/a?token=1',
    'page.md?X-Amz-Signature=abc',
    '/a?x=1&SIG=2',
    'a?to\tken=1',
    'https://example.com/?a%63cess_token=1',
  ])('refuses %j', (address) => {
    expect(urlCarriesCredential(address)).toBe(true);
  });

  test.each([
    'https://example.com/a',
    'a/b.md',
    'a@b.md',
    'mailto:a@example.com',
    'https://example.com/a?q=token',
    'https://example.com/a#?token=1',
    '',
  ])('accepts %j', (address) => {
    expect(urlCarriesCredential(address)).toBe(false);
  });

  test('matches added names in any case, for that call only', () => {
    const address = 'https://example.com/a?secretv2=1';
    expect(urlCarriesCredential(address)).toBe(false);
    expect(urlCarriesCredential(address, ['SecretV2'])).toBe(true);
    expect(urlCarriesCredential('https://example.com/a?SECRETV2=1', ['secretv2'])).toBe(true);
    expect(urlCarriesCredential('https://example.com/a?token=1', ['SecretV2'])).toBe(true);
    expect(urlCarriesCredential(address)).toBe(false);
  });
});

describe('credentialUrlRanges', () => {
  const found = (text: string, extra?: string[]) => credentialUrlRanges(text, extra).map(({ from, to }) => text.slice(from, to));

  test.each([
    ['see https://a.example/?token=abc now', ['https://a.example/?token=abc']],
    ['//u:p@a.example/x', ['//u:p@a.example/x']],
    ['https://a.example/?q=1', []],
    ['参照先（https://a.example/d?token=abc）を開いて申請してください。', ['https://a.example/d?token=abc']],
    ['詳細はhttps://a.example/a?token=abcdefです。次の段落', ['https://a.example/a?token=abcdef']],
    ['https://a.example/?mode=read、https://b.example/?sig=X、後', ['https://b.example/?sig=X']],
    ['https://u:p@a.example/、https://b.example/?sig=X', ['https://u:p@a.example/', 'https://b.example/?sig=X']],
    ['https://a.example/?q=（x）&token=abc end', ['https://a.example/?q=（x）&token=abc']],
    ['https://a.example/?token=A、//b.example/?token=B', ['https://a.example/?token=A', '//b.example/?token=B']],
    ['https://a.example/#top、https://b.example/?token=https://c.example/X', ['https://b.example/?token=https://c.example/X']],
    ['https://a.example/を参照。https://b.example/?token=abc', ['https://b.example/?token=abc']],
    ['https://a.example/?q=1,https://b.example/?token=abc', ['https://b.example/?token=abc']],
    ['https://a.example/?q=1https://b.example/?token=abc', ['https://b.example/?token=abc']],
  ])('finds the URLs of %j', (text, expected) => {
    expect(found(text)).toEqual(expected);
  });

  test('takes further parameter names', () => {
    expect(found('https://a.example/?jwt=x')).toEqual([]);
    expect(found('https://a.example/?jwt=x', ['jwt'])).toEqual(['https://a.example/?jwt=x']);
  });

  test('stays linear in a long list of URLs without spaces', () => {
    const list = Array.from({ length: 20_000 }, (_, i) => `https://a.example/${i}?mode=read`).join('、');
    expect(found(`${list}、https://b.example/?sig=X`)).toEqual(['https://b.example/?sig=X']);
  });
});
