import { encodeBundleRef, IMPORT_LIMITS, ImportBundleError, ImportDiagnosticSchema, ImportSourceFailureError, type LinkRecord } from '@crowi/import-contract';

import { convertStorage } from './conversion';
import { attachmentRef, createReferenceContext, linkBody, resolveConfluenceEvidence } from './references';
import { parseStorage } from './storage';
import { ATTACHMENTS, context, convert, convertAndLink, limits, page, readBack, revisionOf, type Shape, SITE, textOf, xml } from './test-fixtures';

const resolve = (storage: string, references = context()) => {
  const converted = convertAndLink(storage, references);
  return converted.linked.links.map((link, index) => ({
    address: converted.written[index].address,
    evidence: converted.linked.references[index].evidence,
    classification: link.classification,
  }));
};
const link = (inner: string, attributes = '') => `<p><ac:link${attributes}>${inner}</ac:link></p>`;
const pageRef = (title: string, space?: string) => `<ri:page${space ? ` ri:space-key="${space}"` : ''} ri:content-title="${title}"/>`;
const attachment = (filename: string, owner = '') => `<ri:attachment ri:filename="${filename}">${owner}</ri:attachment>`;
const user = (attributes: string) => `<ri:user ${attributes}/>`;

const SOURCE = (ref: string) => ({ type: 'source', ref });
const one = (storage: string) => resolve(storage)[0];
const reason = (classification: LinkRecord['classification']) => (classification.type === 'unresolved' ? classification.type : classification);

describe('the reference table', () => {
  test('pages by their title and space, without guessing', () => {
    expect(one(link(pageRef('Target page')))).toMatchObject({ address: 'confluence-title:DOC/Target%20page', classification: SOURCE('page/200') });
    expect(one(link(pageRef('Target page', 'OTHER')))).toMatchObject({ address: 'confluence-title:OTHER/Target%20page', classification: SOURCE('page/300') });
    expect(one(link(pageRef('target page')))).toMatchObject({ classification: { type: 'unresolved' }, evidence: { candidates: [] } });
    expect(one(link(pageRef('Twin')))).toMatchObject({ evidence: { candidates: ['page/400', 'page/401'] }, classification: { type: 'unresolved' } });
    expect(one(link('<ri:page ri:content-title="Target page" ri:version-at-save="1"/>'))).toMatchObject({ classification: SOURCE('page/200') });
  });

  test('a title with a line break is compared as one line', () => {
    const references = createReferenceContext({ site: SITE, pages: [{ id: '9', spaceKey: 'DOC', title: 'a\nb' }], attachments: [], people: new Map() });
    expect(resolve(link(pageRef('a&#10;b')), references)[0]).toMatchObject({ address: 'confluence-title:DOC/a%20b', classification: SOURCE('page/9') });
  });

  test('anchors are written but never resolved', () => {
    expect(one(link('', ' ac:anchor="intro"'))).toMatchObject({ address: 'confluence-page:100#intro', classification: { type: 'unresolved' } });
    expect(one('<h1>Intro</h1><p><a href="#intro">x</a></p>')).toMatchObject({
      address: 'confluence-page:100#intro',
      evidence: { type: 'unresolved', reason: 'unsupported' },
    });
    expect(one(link(pageRef('Target page'), ' ac:anchor="a b"'))).toMatchObject({
      address: 'confluence-title:DOC/Target%20page#a%20b',
      evidence: { type: 'unresolved', reason: 'unsupported' },
    });
  });

  test('users', () => {
    const storage = `<p>${user('ri:account-id="acc-1"')} ${link(user('ri:account-id="gone"')).slice(3, -4)} ${user('ri:userkey="k1"')} ${user('')}</p>`;
    const converted = convertAndLink(storage);
    expect(converted.written.map((written) => written.address)).toEqual([
      'confluence-user:acc-1',
      'confluence-user:gone',
      'confluence-user-key:k1',
      'confluence-unsupported:user',
    ]);
    expect(converted.linked.links.map((item) => reason(item.classification))).toEqual([SOURCE('person/acc-1'), 'unresolved', 'unresolved', 'unresolved']);
    expect(converted.personIds).toEqual(['acc-1', 'gone']);
    const [shape] = readBack(converted.body);
    expect(shape.type === 'p' && textOf(shape.runs)).toBe('@Alice Example Confluence user gone [Confluence: 不明な利用者] [Confluence: 不明な利用者]');
  });

  test('an account id with a control character is no id', () => {
    const converted = convertAndLink(link(user('ri:account-id="a&#9;b"')));
    expect(converted.written[0].address).toBe('confluence-unsupported:user');
    expect(converted.personIds).toEqual([]);
  });

  test('an empty account id is no id', () => {
    const converted = convertAndLink(link(user('ri:account-id=""')));
    expect(converted.written[0].address).toBe('confluence-unsupported:user');
    expect(converted.personIds).toEqual([]);
  });

  test('the display name of a user mentions nobody, in or outside a link', () => {
    const references = context({ people: new Map([['acc-1', 'bob [[x]] :smile: @eve']]) });
    const mention = user('ri:account-id="acc-1"');
    for (const storage of [
      `<p>${mention}</p>`,
      `<p><a href="https://e.test/o">${mention}</a></p>`,
      `<p><a href="confluence-x">${mention}</a></p>`,
      `<table><tbody><tr><td>${mention}</td></tr></tbody></table>`,
    ]) {
      const converted = convertAndLink(storage, references);
      expect(converted.linked.links.filter((item) => item.destination.raw.startsWith('bob'))).toEqual([]);
      expect(JSON.stringify(readBack(converted.body))).toContain('bob');
    }
    expect(convertAndLink(`<p><a href="confluence-x">${mention}</a></p>`, references).written).toEqual([]);
  });

  test('attachments belong to their page', () => {
    expect(one(link(attachment('photo.png')))).toMatchObject({
      address: 'confluence-attachment:100/photo.png',
      classification: SOURCE(attachmentRef('a1', 1)),
    });
    expect(one(link(attachment('photo.png', pageRef('Target page'))))).toMatchObject({
      address: 'confluence-attachment:200/photo.png',
      classification: SOURCE(attachmentRef('a2', 3)),
    });
    expect(one(link(attachment('photo.png', pageRef('Twin'))))).toMatchObject({
      address: 'confluence-attachment-owner:DOC/Twin/photo.png',
      evidence: { candidates: [] },
    });
    expect(one(link(attachment('photo.png', '<ri:blog-post ri:content-title="Post"/>')))).toMatchObject({
      address: 'confluence-attachment-unsupported:blog-post/photo.png/Post',
      evidence: { type: 'unresolved', reason: 'unsupported' },
    });
    expect(one(link(attachment('photo.png', `${pageRef('Target page')}${pageRef('Source')}`)))).toMatchObject({
      address: 'confluence-attachment-unsupported:multiple/photo.png',
    });
    expect(one(link(attachment('missing.png')))).toMatchObject({ evidence: { candidates: [] } });
    const twice = context({ attachments: [...ATTACHMENTS, { id: 'a9', pageId: '100', version: 1, filename: 'photo.png', sizeBytes: 1 }] });
    expect(resolve(link(attachment('photo.png')), twice)[0]).toMatchObject({ classification: { type: 'unresolved' } });
  });

  test('other resource identifiers are unsupported', () => {
    for (const [inner, address] of [
      ['<ri:space ri:space-key="S"/>', 'confluence-unsupported:space/S'],
      ['<ri:shortcut ri:key="jira"/>', 'confluence-unsupported:shortcut/jira'],
      ['<ri:content-entity ri:content-id="5"/>', 'confluence-unsupported:content-entity/5'],
      ['<ri:blog-post ri:content-title="B"/>', 'confluence-unsupported:blog-post/B'],
      ['<ri:whatever/>', 'confluence-unsupported:whatever'],
    ]) {
      expect(one(link(inner))).toMatchObject({ address, evidence: { type: 'unresolved', reason: 'unsupported' } });
    }
  });

  test('images point at attachments, and pictures of other sites are links', () => {
    const image = (inner: string, attributes = '') => `<p><ac:image${attributes}>${inner}</ac:image></p>`;
    const converted = convertAndLink(image(attachment('photo.png'), ' ac:alt="Photo" ac:width="10"'));
    expect(converted.body).toBe('![Photo](<confluence-attachment:100/photo.png>)');
    expect(converted.linked.links[0].classification).toEqual(SOURCE(attachmentRef('a1', 1)));
    expect(converted.diagnostics).toHaveLength(1);
    expect(convertAndLink(image('<ri:url ri:value="https://o.test/i.png"/>')).body).toBe('[https\\://o.test/i.png](<https://o.test/i.png>)');
    expect(convertAndLink('<p><img src="https://o.test/i.png" alt="alt"/></p>').body).toBe('[alt](<https://o.test/i.png>)');
  });

  test('text after an image is not read as its attributes', () => {
    const converted = convertAndLink(`<p><ac:image>${attachment('photo.png')}</ac:image>{width=10} <strong>{a}</strong></p>`);
    expect(readBack(converted.body)).toMatchObject([{ type: 'p', runs: [{ img: true }, { t: '{', m: 'c' }, { t: 'width=10} ' }, { t: '{a}', m: 'b' }] }]);
  });

  test.each([
    `<p><ac:image>${attachment('photo.png')}<ri:url ri:value="https://o.test/i.png"/></ac:image></p>`,
    `<p><ac:image>${attachment('photo.png')}${attachment('other.png')}</ac:image></p>`,
    `<p><ac:image><ri:url ri:value="https://o.test/i.png"/>${pageRef('Target page')}</ac:image></p>`,
    `<p>a<br>${pageRef('Target page')}</br></p>`,
  ])('a reference that is not written is diagnosed: %s', (storage) => {
    expect(convertAndLink(storage).diagnostics.filter((diagnostic) => diagnostic.message.endsWith('is not kept.'))).toHaveLength(1);
  });

  test('the title and the other content of an image follow as a paragraph', () => {
    const converted = convertAndLink(`<p><ac:image ac:title="T">${attachment('photo.png')}<ac:caption><p>Cap</p></ac:caption></ac:image></p>`);
    expect(converted.body).toContain('T\n\n');
    expect(converted.body).toContain('Cap');
  });

  const linked = (href: string, image: string, text = '') =>
    `<a href="${xml(href)}">${text}<ac:image ac:alt="${xml('a|b "c" [[d]] $e$')}">${image}</ac:image></a>`;

  test.each(['paragraph', 'cell'])('an image within a link is HTML, in a %s', (where) => {
    const inner = linked("https://e.test/a b?x=1&y=<2>|'3", attachment("Bob's.png"), 'see ');
    const converted = convertAndLink(where === 'paragraph' ? `<p>${inner} after</p>` : `<table><tbody><tr><td>${inner}</td></tr></tbody></table>`);
    const href = "https://e.test/a%20b?x=1&y=%3C2%3E|'3";
    expect(converted.written.map((written) => written.address)).toEqual(["https://e.test/a b?x=1&y=%3C2%3E|'3", href, "confluence-attachment:100/Bob's.png"]);
    expect(converted.linked.links.map((item) => reason(item.classification))).toEqual([
      { type: 'external', url: "https://e.test/a b?x=1&y=%3C2%3E|'3" },
      { type: 'external', url: href },
      SOURCE(attachmentRef('a3', 1)),
    ]);
    const shapes = readBack(converted.body);
    const runs = where === 'paragraph' ? (shapes[0] as Extract<Shape, { type: 'p' }>).runs : (shapes[0] as Extract<Shape, { type: 'table' }>).rows[1][0];
    expect(runs.find((run) => run.img)).toEqual({ t: 'a|b "c" [[d]] $e$', m: '', l: `${href} confluence-attachment:100/Bob's.png`, img: true });
  });

  test('a picture of another site within a link follows it', () => {
    const converted = convertAndLink(`<p>${linked('https://e.test/o', '<ri:url ri:value="https://o.test/i.png"/>', 'text')}</p>`);
    expect(converted.written.map((written) => written.address)).toEqual(['https://e.test/o', 'https://o.test/i.png']);
    expect(converted.body).not.toContain('<img');
    const alone = convertAndLink(`<p><a href="https://e.test/o"><img src="https://o.test/i.png"/></a></p>`);
    expect(alone.written.map((written) => written.address)).toEqual(['https://e.test/o', 'https://o.test/i.png']);
  });

  test('a linked image in a link to an attachment or a heading stays within the written destinations', () => {
    const storage = `<p><ac:link ac:anchor="x">${pageRef('Target page')}<ac:link-body><ac:image>${attachment('photo.png')}</ac:image></ac:link-body></ac:link></p>`;
    expect(resolve(storage).map((item) => item.address)).toEqual(['confluence-title:DOC/Target%20page#x', 'confluence-attachment:100/photo.png']);
  });

  test('URLs: the same site is no candidate, other origins are external', () => {
    const evidence = (href: string) => resolve(`<p><a href="${href}">x</a></p>`)[0].evidence;
    expect(evidence(`${SITE}/foo`)).toEqual({ type: 'source', candidates: [] });
    expect(evidence('http://wiki.example.test/foo')).toEqual({ type: 'external' });
    expect(evidence('https://o.test/foo')).toEqual({ type: 'external' });
    expect(evidence('mailto:a@b.test')).toEqual({ type: 'external' });
    expect(evidence('tel:123')).toEqual({ type: 'external' });
    for (const href of ['/foo', 'page', '//o.test/x', 'https:page', 'ftp://o.test/x', 'javascript:alert(1)']) {
      expect([href, evidence(href)]).toEqual([href, { type: 'source', candidates: [] }]);
    }
  });

  test('an address that claims to be written by this package is resolved only by its own rules', () => {
    const destination = { kind: 'link', address: 'confluence-title:%/x', location: { start: 0, end: 1, unit: 'utf16' } } as never;
    expect(resolveConfluenceEvidence(destination, context())).toEqual({ type: 'source', candidates: [] });
  });

  test('refuses a site that is not https', () => {
    for (const site of ['http://x.test', 'x', '']) {
      expect(() => context({ site })).toThrow(ImportSourceFailureError);
    }
  });
});

describe('too large attachments', () => {
  const sized = (size: number) => context({ attachments: [{ id: 'b', pageId: '100', version: 1, filename: 'big.bin', sizeBytes: size }, ...ATTACHMENTS] });
  const notice = `\\[Confluence: 大きすぎて取り込めない添付 big.bin (${IMPORT_LIMITS.blobBytes + 1} bytes)\\]`;
  const over = IMPORT_LIMITS.blobBytes + 1;

  test('the size at the limit stays a link', () => {
    const converted = convertAndLink(link(attachment('big.bin')), sized(IMPORT_LIMITS.blobBytes));
    expect(converted.written).toHaveLength(1);
    expect(converted.body).not.toContain('大きすぎて');
  });

  test('over the limit: at the reference and once at the end, with no destination', () => {
    const storage = `<p><ac:link>${attachment('big.bin')}<ac:link-body>body</ac:link-body></ac:link> <ac:image>${attachment('big.bin')}</ac:image></p><p><a href="https://e.test/a"><ac:image>${attachment('big.bin')}</ac:image></a></p>`;
    const converted = convertAndLink(storage, sized(over));
    expect(converted.written.map((written) => written.address)).toEqual(['https://e.test/a']);
    expect(converted.body.split(notice)).toHaveLength(5);
    expect(converted.body).toContain('body ');
    expect(converted.body.endsWith(`\n\n${notice}`)).toBe(true);
  });

  test('without a reference the line is at the end, and another page does not list it', () => {
    expect(convertAndLink('<p>x</p>', sized(over)).body).toBe(`x\n\n${notice}`);
    const converted = convertAndLink(
      link(attachment('other.bin', pageRef('Target page'))),
      context({ attachments: [{ id: 'c', pageId: '200', version: 1, filename: 'other.bin', sizeBytes: over }] }),
    );
    expect(converted.body).toContain('other.bin');
    expect(converted.body.split('大きすぎて')).toHaveLength(2);
    expect(converted.written).toEqual([]);
  });

  test.each([
    ['<p>x</p>', []],
    [`<p><ac:link>${attachment('icon@2x.png')}</ac:link></p>`, ['0/0']],
  ])('a name written as inline code keeps every diagnostic within the schema: %s', (storage, locations) => {
    const references = context({ attachments: [{ id: 'd', pageId: '100', version: 1, filename: 'icon@2x.png', sizeBytes: over }] });
    const converted = convertAndLink(storage, references);
    expect(converted.body).toContain('`icon@2x.png`');
    expect(converted.diagnostics.map((diagnostic) => diagnostic.sourceLocation)).toEqual(locations);
    for (const diagnostic of converted.diagnostics) expect(ImportDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
  });

  test('the limit is the one passed in', () => {
    const bounds = limits({ blobBytes: 1 });
    expect(convert('<p/>', context(), bounds).body.split('大きすぎて')).toHaveLength(3);
  });
});

describe('linkBody', () => {
  test('positions are UTF-16 offsets after a BOM and a surrogate pair', () => {
    const converted = convertStorage(page, parseStorage('<p>\uFEFF😀 <a href="https://e.test/x">𝒳</a></p>', IMPORT_LIMITS), context(), IMPORT_LIMITS);
    const linked = linkBody(revisionOf(converted.body), converted.written, context());
    const [reference] = linked.references;
    expect(converted.body.slice(reference.start, reference.end)).toContain('https://e.test/x');
    expect(linked.links[0].location).toEqual({ start: reference.start, end: reference.end, unit: 'utf16' });
    expect(linked.links[0].revision).toBe(encodeBundleRef('revision', '100:current'));
  });

  test('refuses destinations that differ from the written ones', () => {
    const converted = convert('<p><a href="https://e.test/x">x</a></p>');
    const revision = revisionOf(converted.body);
    for (const written of [[], [{ address: 'https://e.test/y' }]]) {
      expect(() => linkBody(revision, written, context())).toThrow(ImportBundleError);
    }
  });
});

describe('URLs of this site', () => {
  const classify = (storage: string, references = context()) => resolve(storage, references)[0].classification;
  const a = (href: string) => `<p><a href="${href}">x</a></p>`;

  test.each([
    [`${SITE}/wiki/spaces/DOC/pages/200`],
    [`${SITE}/wiki/spaces/DOC/pages/200/A+Title`],
    ['/wiki/spaces/DOC/pages/200'],
    [`${SITE}/wiki/pages/viewpage.action?pageId=200`],
    ['/wiki/pages/viewpage.action?spaceKey=DOC&amp;pageId=200'],
  ])('%s names page 200', (href) => {
    expect(classify(a(href))).toEqual(SOURCE('page/200'));
  });

  test.each([
    `${SITE}/wiki/spaces/OTHER/pages/200`,
    `${SITE}/wiki/spaces/DOC/pages/999`,
    `${SITE}/wiki/spaces/DOC/pages/200#section`,
    `${SITE}/wiki/pages/viewpage.action?pageId=200&amp;pageId=200`,
    `${SITE}/wiki/x/AbCd`,
    `${SITE}/wiki/display/DOC/Target`,
    'spaces/DOC/pages/200',
    '//wiki.example.test/wiki/spaces/DOC/pages/200',
  ])('%s is left unresolved', (href) => {
    expect(classify(a(href)).type).toBe('unresolved');
  });

  test('a page URL of another origin is external', () => {
    expect(classify(a('https://other.example.test/wiki/spaces/DOC/pages/200'))).toMatchObject({ type: 'external' });
  });

  test.each([
    ['/wiki/download/attachments/100/photo.png', 'attachment/a1%3Av1'],
    [`${SITE}/wiki/download/attachments/200/photo.png?version=3`, 'attachment/a2%3Av3'],
    ['/wiki/download/attachments/100/Bob%27s.png', 'attachment/a3%3Av1'],
  ])('%s names an attachment', (href, ref) => {
    expect(classify(a(href))).toEqual(SOURCE(ref));
    expect(classify(`<p><img src="${href}"/></p>`)).toEqual(SOURCE(ref));
  });

  test.each([
    '/wiki/download/attachments/200/photo.png?version=2',
    '/wiki/download/attachments/200/photo.png?version=3&amp;version=3',
    '/wiki/download/attachments/300/photo.png',
    '/wiki/download/attachments/100/Photo.png',
    '/wiki/download/attachments/100/photo%2525.png',
  ])('%s names no attachment', (href) => {
    expect(classify(a(href)).type).toBe('unresolved');
  });

  test.each(['oversized', 'unavailable'] as const)('an %s attachment is a notice in both forms of reference and has no ref', (unpublished) => {
    const references = context({ attachments: [{ id: 'a9', pageId: '100', version: 1, filename: 'gone.png', sizeBytes: 10, unpublished }] });
    const notice = unpublished === 'oversized' ? '大きすぎて取り込めない添付 gone.png' : '取得できなかった添付 gone.png';
    for (const storage of [
      link(attachment('gone.png')),
      `<p><ac:image><ri:attachment ri:filename="gone.png"/></ac:image></p>`,
      a('/wiki/download/attachments/100/gone.png'),
      `<p><img src="${SITE}/wiki/download/attachments/100/gone.png"/></p>`,
      `<p><ac:image><ri:url ri:value="/wiki/download/attachments/100/gone.png"/></ac:image></p>`,
    ]) {
      const converted = convertAndLink(storage, references);
      // The reference itself and one line at the end of the page.
      expect(converted.body.match(new RegExp(notice.replace('.', '\\.'), 'g'))?.length).toBe(2);
      expect(converted.linked.links).toEqual([]);
    }
  });
});
