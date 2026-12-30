/**
 * The rewrite of one revision body and its checks, run through
 * `prepareImportedRevision` with records from the real parser.
 */
import { type BodyRewriteInventory, enumerateBodyRewriteSites } from '@crowi/import-contract';
import { ATTACHMENT_ID, blockedCode, buildInput, type InputOptions, PAGE_PATH, prepared, REVISION_REF, type TargetSpec } from 'src/test/import-body-input';
import { prepareImportedRevision } from './body-preparation';
import { type BodyRewrite, rewriteImportedBody, verifyBodyRewrite, verifyPreparedDestinations } from './body-rewrite';

const FILE = `/api/attachments/${ATTACHMENT_ID}`;
const guide: TargetSpec = { page: '/imports/guide' };
const image: TargetSpec = { attachment: ATTACHMENT_ID };

const TARGETS: Record<string, TargetSpec> = {
  '/old': guide,
  '/old?a=7': guide,
  '/old guide': guide,
  '/twin/': { page: '/imports/twin/', id: 'twin' },
  '/people/42': { person: 'alice' },
  'old.pdf': image,
  'old.png': image,
  '/old.png': image,
  oldname: { person: 'alice' },
  'http://old.example/x': guide,
  'https://old.example/x': guide,
};

const run = async (body: string, options: InputOptions = {}): Promise<string> =>
  (await prepared(body, { ...options, targets: { ...TARGETS, ...options.targets } })).body;
const code = (body: string, options: InputOptions = {}): Promise<string> => blockedCode(body, { ...options, targets: { ...TARGETS, ...options.targets } });
const keep: InputOptions = { input: { sourceAddressText: 'keep' } };

const to = '</imports/guide>';

describe('pages, people and files (AC-3, AC-4, AC-5)', () => {
  test.each([
    ['a page, without the source query', '[手順](/old?a=7)', `[手順](${to})`],
    ['a titled link', '[手順](/old "title")', `[手順](${to} "title")`],
    ['a portal keeps its slash', '[t](/twin/)', '[t](</imports/twin/>)'],
    ['a person', '[担当者](/people/42)', '[担当者](</user/alice>)'],
    ['a file', '[資料](old.pdf)', `[資料](<${FILE}>)`],
    ['an image with its attributes', '![案内図](old.png){width=60%}', `![案内図](<${FILE}>){width=60%}`],
    ['an HTML image', '<img src="old.png" alt="図">', `<img src="${FILE}" alt="図">`],
    ['a mention', '担当は @oldname', '担当は @alice'],
    ['a wiki link with a label', '[[/old|手順]]', `[手順](${to})`],
    ['a wiki link that shows its address', '[[/old]]', `[/imports/guide](${to})`],
    ['a link with a space', '[手順](/old guide)', `[手順](${to})`],
    ['an autolink', '<http://old.example/x>', `[/imports/guide](${to})`],
    ['a bare URL', 'see https://old.example/x now', `see [/imports/guide](${to}) now`],
    ['a bare URL after "!"', '!https://old.example/x', `\\![/imports/guide](${to})`],
    ['a bare URL after "!" behind an escaped backslash', '\\\\!https://old.example/x', `\\\\\\![/imports/guide](${to})`],
    ['a bare URL after an escaped "!"', '\\!https://old.example/x', `\\![/imports/guide](${to})`],
    ['a label that already is the new address', '[/imports/guide](/old)', `[/imports/guide](${to})`],
    ['an HTML link', '<a href="/old">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['a label that is the address', '[/old](/old)', `[/imports/guide](${to})`],
    ['an address inside a longer label', '[see /old now](/old)', `[see 参照先不明 now](${to})`],
    ['an address after a line break in a label', '[see\n/old](/old)', `[see 参照先不明](${to})`],
    ['an address after a line break in an alt', '![see\n/old.png](/old.png)', `![see 参照先不明](<${FILE}>)`],
  ])('%s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });

  test('a mention of a username with underscores stays a mention', async () => {
    for (const username of ['_bob_', '__x__', 'a-b']) {
      const revision = await prepared('担当は @oldname', { targets: { oldname: { person: username } } });
      expect(revision.body).toBe(`担当は @${username.replace(/_/g, '\\_')}`);
      expect(revision.meta.mentions).toEqual([{ username }]);
    }
  });

  test('a username the wiki does not accept needs an inert decision, a hyphenated one does not', async () => {
    await expect(code('@oldname', { targets: { oldname: { person: 'a.b' } } })).resolves.toBe('link-decision-missing');
    await expect(run('@oldname', { targets: { oldname: { person: 'a-b' } } })).resolves.toBe('@a-b');
  });

  test('a link to a person needs a username the wiki accepts, a hyphenated one does', async () => {
    const targets = (username: string) => ({ '/people/42': { person: username } });
    await expect(code('[x](/people/42)', { targets: targets('a.b') })).resolves.toBe('link-decision-missing');
    await expect(run('[x](/people/42)', { targets: targets('a-b') })).resolves.toBe('[x](</user/a-b>)');
  });

  test('a page whose path would read as an attachment stops, one without an id does not', async () => {
    await expect(code('[x](/old)', { targets: { '/old': { page: `/imports/files/${ATTACHMENT_ID}` } } })).resolves.toBe('body-rewrite-mismatch');
    await expect(run('[x](/old)', { targets: { '/old': { page: '/imports/files/abc' } } })).resolves.toBe('[x](</imports/files/abc>)');
  });

  test('an external address that would read as an attachment stops, another does not', async () => {
    await expect(code(`[x](https://example.org/files/${ATTACHMENT_ID})`)).resolves.toBe('body-rewrite-mismatch');
    await expect(run('[x](https://example.org/file/abc)')).resolves.toBe('[x](https://example.org/file/abc)');
  });

  test('an image must go to a file', async () => {
    const input = buildInput('![x](https://docs.example.org/a.png)');
    const page = { kind: 'page' as const, ref: 'page/guide' as never, path: '/imports/guide', fragment: null };
    const links = input.links.map((link) => ({ ...link, plan: { ...link.plan, disposition: 'rewrite' as const, targetRef: page.ref }, target: page }));
    await expect(prepareImportedRevision({ ...input, links })).resolves.toMatchObject({ kind: 'blocked', issue: { code: 'link-decision-missing' } });
    await expect(run('![x](old.png)')).resolves.toBe(`![x](<${FILE}>)`);
  });
});

describe('a destination path with Japanese and a space (AC-3)', () => {
  const targets: Record<string, TargetSpec> = { '/old': { page: '/imports/手順 書/', id: 'manual' } };
  const path = '/imports/%E6%89%8B%E9%A0%86+%E6%9B%B8/';

  test.each([
    ['a Markdown link', '[x](/old)', `[x](<${path}>)`],
    ['an HTML link', '<a href="/old">x</a>', `<a href="${path}">x</a>`],
  ])('is encoded in %s', async (_name, body, expected) => {
    await expect(run(body, { targets })).resolves.toBe(expected);
  });
});

describe('HTML attribute quoting (AC-3)', () => {
  test.each([
    ['single quotes', "<a href='/old'>x</a>"],
    ['no quotes', '<a href=/old>x</a>'],
  ])('rewrites an attribute written with %s', async (_name, body) => {
    await expect(run(body)).resolves.toBe('<a href="/imports/guide">x</a>');
  });
});

describe('headings and fragments (AC-3, AC-27)', () => {
  const heading = (anchor: string): TargetSpec => ({ page: PAGE_PATH, anchor, id: 'p1' });

  test('a fragment of this page stays local and is encoded', async () => {
    await expect(run('## 概要\n\n[概要](#%E6%A6%82%E8%A6%81)')).resolves.toBe('## 概要\n\n[概要](<#%E6%A6%82%E8%A6%81>)');
  });

  test('a fragment of another page is carried over', async () => {
    await expect(
      run('[概要](/old#top)', { targets: { '/old#top': { page: '/imports/guide', anchor: '概要', revision: 'revision/r2' as never } } }),
    ).resolves.toBe('[概要](</imports/guide#%E6%A6%82%E8%A6%81>)');
  });

  test('a lost fragment needs its approval', async () => {
    const targets = { '/old#top': guide };
    await expect(run('[概要](/old#top)', { targets })).resolves.toBe(`[概要](${to})`);
    await expect(code('[概要](/old#top)', { targets, approve: false })).resolves.toBe('link-decision-missing');
  });

  test('a heading that is not shown, or a reserved id, is refused; a heading that is shown is accepted', async () => {
    await expect(code('[概要](#nowhere)')).resolves.toBe('link-decision-missing');
    await expect(code('# \\_r_1\\_\n\n[概要](#_r_1_)', { targets: { '#_r_1_': heading('_r_1_') } })).resolves.toBe('link-decision-missing');
    await expect(run('# r1\n\n[概要](#r1)')).resolves.toBe('# r1\n\n[概要](<#r1>)');
  });

  test('a heading whose id the page drops is left out, and a link to it needs the approval to lose the fragment', async () => {
    const body = '# \\_r_1\\_\n\n[概要](#_r_1_)';
    const targets = { '#_r_1_': { page: PAGE_PATH, id: 'p1' } };
    await expect(code(body, { targets, approve: false })).resolves.toBe('link-decision-missing');
    await expect(run(body, { targets })).resolves.toBe('# \\_r_1\\_\n\n[概要](</imports/here>)');
    const revision = await prepared('# \\_r_1\\_\n\n# ok');
    expect(revision.viewableHeadingAnchors.map((anchor) => anchor.id)).toEqual(['ok']);
  });

  test('a repeated heading is reached by its own anchor, in a table too', async () => {
    const body = '## a\n\n## a\n\n| x |\n|---|\n| [to](#a-1) |';
    await expect(run(body)).resolves.toBe('## a\n\n## a\n\n| x |\n|---|\n| [to](<#a-1>) |');
  });

  test('a heading whose id moved cannot be pointed at by its old id', async () => {
    const body = '## @a\n\n## b\n\n[to](#b)';
    const targets = (anchor: string): Record<string, TargetSpec> => ({ a: { person: 'b' }, '#b': heading(anchor) });
    await expect(code(body, { targets: targets('b') })).resolves.toBe('link-decision-missing');
    await expect(run(body, { targets: targets('b-1') })).resolves.toBe('## @b\n\n## b\n\n[to](<#b-1>)');
  });
});

describe('external addresses (AC-6, AC-7)', () => {
  test.each([
    ['with its query and fragment', '[参考](https://docs.example.org/guide?q=1#top)'],
    ['an autolink', '<https://docs.example.org/>'],
    ['an image', '![x](https://docs.example.org/a.png)'],
    ['an iframe', '<iframe src="https://video.example.org/p" title="t"></iframe>'],
  ])('keeps an external address %s', async (_name, body) => {
    await expect(run(body)).resolves.toBe(body);
  });

  const external = (url: string): Record<string, TargetSpec> => ({ [url]: 'external' });

  test.each([
    ['with credentials', 'https://user:pw@docs.example.org/'],
    ['on the target wiki', 'https://wiki.example/private'],
    ['that is not http', 'mailto:a@example.org'],
    ['that is not a URL', 'https://[bad'],
  ])('refuses an external address %s', async (_name, url) => {
    await expect(code(`[x](${url})`, { targets: external(url) })).resolves.toBe('link-decision-missing');
  });

  test('loopback is refused only when it counts as this wiki', async () => {
    const body = '[x](http://localhost:3000/a)';
    await expect(run(body)).resolves.toBe(body);
    await expect(code(body, { input: { includeLoopback: true } })).resolves.toBe('link-decision-missing');
  });

  test('an iframe the page does not allow needs to be inert', async () => {
    await expect(code('<iframe src="http://video.example.org/p"></iframe>')).resolves.toBe('link-decision-missing');
    await expect(run('<iframe src="http://video.example.org/p"></iframe>', { targets: { 'http://video.example.org/p': 'inert' } })).resolves.toBe(
      '<div>参照先不明</div>',
    );
  });
});

describe('ordinary bodies keep what they may keep, byte for byte (AC-6, AC-8, AC-9)', () => {
  test.each([
    ['an external reference definition', '[x][d]\n\n[d]: https://docs.example.org/'],
    ['an external HTML link', '<a href="https://docs.example.org/">x</a>'],
    ['an external HTML image', '<img src="https://docs.example.org/a.png">'],
  ])('%s', async (_name, body) => {
    await expect(run(body)).resolves.toBe(body);
  });

  test.each<[string, string, string, InputOptions]>([
    ['a Markdown link title', '[x](/old "/old")', `[x](${to})`, {}],
    ['a definition title', '[x][d]\n\n[d]: /old "/old"', `[x][d]\n\n[d]: ${to}`, {}],
    ['the title of a kept external link', '[x](https://docs.example.org/ "/nowhere") [y](/nowhere)', '[x](https://docs.example.org/) `y`', {}],
    [
      'the title of a kept external iframe',
      '<iframe src="https://video.example.org/p" title="/nowhere"></iframe>\n\n[y](/nowhere)',
      '<iframe src="https://video.example.org/p"></iframe>\n\n`y`',
      {},
    ],
  ])('removes an address from %s', async (_name, body, expected, options) => {
    await expect(run(body, options)).resolves.toBe(expected);
  });

  test('keeps the title of a link that is written anew', async () => {
    await expect(run('[a](<> "t")', { targets: { '': guide } })).resolves.toBe(`[a](${to} "t")`);
  });
});

describe('unresolved links become text (AC-7, AC-28)', () => {
  test.each([
    ['a link', '[旧資料](https://old.example/private/42)', '`旧資料`'],
    ['a label that is the address', '[https://old.example/private/42](https://old.example/private/42)', '`参照先不明`'],
    ['no label', '[](/nowhere)', '`参照先不明`'],
    ['a label with a backtick', '[a \\` b](/nowhere)', '``a ` b``'],
    ['a label in a table cell with a pipe', '| a |\n|---|\n| [x\\|y](/nowhere) |', '| a |\n|---|\n| `x\\|y` |'],
    ['an emoji shortcode', '[:link: 詳細](/nowhere)', '`🔗 詳細`'],
    ['a hard break', '[a  \nb](/nowhere)', '`a b`'],
    ['an HTML link', '<a href="/nowhere">手順</a>', '<a >手順</a>'],
    ['an HTML image', '<img src="/nowhere" alt="x">', '<img  alt="x">'],
    ['an iframe', '<iframe src="https://old.example/player" title="映像"></iframe>', '<div>映像</div>'],
  ])('%s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });

  test('a mention keeps its old name as text', async () => {
    await expect(run('担当は @gone', { targets: { gone: 'inert' } })).resolves.toBe('担当は `@gone`');
  });

  test('needs the approval of each link', async () => {
    await expect(code('[x](/nowhere)', { approve: false })).resolves.toBe('link-decision-missing');
  });

  test('keeps a changed label as it is shown, and an unchanged one as written', async () => {
    for (const label of [':link: 詳細', 'a  \nb', 'a\\\nb', '**x** `y`', '![i](old.png)x'.slice(12)]) {
      await expect(run(`[${label}](/old)`)).resolves.toBe(`[${label}](${to})`);
    }
    await expect(run('# [:link: a](/old)\n\n| h |\n|---|\n| [a  b](/old) |\n\n[:smile:][d] ![:x: y](old.png)\n\n[d]: /old')).resolves.toBe(
      `# [:link: a](${to})\n\n| h |\n|---|\n| [a  b](${to}) |\n\n[:smile:][d] ![:x: y](<${FILE}>)\n\n[d]: </imports/guide>`,
    );
    await expect(run('[[/old|:smile: 手順]] [:smile:](/old guide)')).resolves.toBe(`[:smile: 手順](${to}) [:smile:](${to})`);
  });
});

describe('a linked image of which one address is unresolved (AC-7, AC-8)', () => {
  test.each([
    ['HTML in HTML', '<a href="/old"><img src="/nowhere" alt="図"></a>', '<a href="/imports/guide"><img  alt="図"></a>'],
    [
      'HTML in an external HTML link',
      '<a href="https://docs.example.org/"><img src="/nowhere" alt="図"></a>',
      '<a href="https://docs.example.org/"><img  alt="図"></a>',
    ],
    ['text around it', '<a href="/old">p <em><img src="/nowhere" alt="図"> q</em></a>', '<a href="/imports/guide">p <em><img  alt="図"> q</em></a>'],
    [
      'two, one of which stays',
      '<a href="/old"><img src="/nowhere" alt="図"><img src="old.png" alt="絵"></a>',
      `<a href="/imports/guide"><img  alt="図"><img src="${FILE}" alt="絵"></a>`,
    ],
    ['no alt', '<a href="/old"><img src="/nowhere"></a>', '<a href="/imports/guide"><img ></a>'],
    ['the image stays', '<a href="/nowhere"><img src="old.png" alt="図"></a>', `<a ><img src="${FILE}" alt="図"></a>`],
    ['text around it in a reference', '[z ![図](/nowhere.png) y][d]\n\n[d]: /old', `[z \`図\` y][d]\n\n[d]: ${to}`],
    ['Markdown in a reference', '[![図](/nowhere.png)][d]\n\n[d]: /old', `[\`図\`][d]\n\n[d]: ${to}`],
  ])('%s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });
});

describe('HTML, escapes and titles (AC-8)', () => {
  test.each([
    ['a title that holds the address goes', '<a href="/old" title="/old">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['a title written first', '<a title="/old" href="/old">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['an ordinary title stays', '<a href="/old" title="old">手順</a>', '<a href="/imports/guide" title="old">手順</a>'],
    ['a repeated title goes with all its spellings', '<a href="/old" title="ok" title="/old">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['an entity in the address', '<a href="/o&#108;d">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['a link over several lines', '[first\nsecond](\n/old\n)', `[first\nsecond](\n${to}\n)`],
  ])('%s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });

  const source = 'https://old.example/private/42';
  test.each([
    ['rewritten HTML', `<a href="${source}"><span title="${source}">資料</span></a>`, {}],
    ['inert HTML', `<a href="${source}"><span title="${source}">資料</span></a>`, { targets: { [source]: 'inert' as const } }],
    ['rewritten Markdown', `[<span title="${source}">資料</span>](${source})`, { targets: { [source]: guide } }],
    ['inert Markdown', `[<span title="${source}">資料</span>](${source})`, {}],
  ])('stops on an address in a title inside %s', async (_name, body, options) => {
    await expect(code(body, options)).resolves.toBe('source-address-visible');
  });

  test('a title outside the link keeps every byte, and a title inside without the address does not stop', async () => {
    await expect(run('<span title="/private/42">外</span> <a href="/private/42">資料</a>')).resolves.toBe('<span title="/private/42">外</span> <a >資料</a>');
    await expect(run('<a href="/old"><span title="資料">資料</span></a>')).resolves.toBe('<a href="/imports/guide"><span title="資料">資料</span></a>');
  });
});

describe('reference definitions (AC-9, AC-29)', () => {
  test.each([
    ['full', '[手順][doc]\n\n[doc]: /old', `[手順][doc]\n\n[doc]: ${to}`],
    ['collapsed and shortcut', '[手順][] [手順]\n\n[手順]: /old "t"', `[手順][] [手順]\n\n[手順]: ${to} "t"`],
    ['image', '![図][doc]\n\n[doc]: old.png', `![図][doc]\n\n[doc]: <${FILE}>`],
    ['an unused definition', '[doc]: /old\n\ntext', `[doc]: ${to}\n\ntext`],
    ['inert removes the definition and every use', '[x][d] and [d]\n\n[d]: /nowhere', '`x` and `d`\n\n'],
    ['inert with a second definition of the same name', '[x][d]\n\n[d]: /nowhere\n\n[d]: /old', `\`x\`\n\n\n\n[d]: ${to}`],
  ])('%s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });

  test('a link without a destination token keeps its label', async () => {
    const options = { targets: { '': guide } };
    await expect(run('[a]() [**b**]()', options)).resolves.toBe(`[a](${to}) [**b**](${to})`);
    await expect(run('![a]()', { targets: { '': image } })).resolves.toBe(`![a](<${FILE}>)`);
  });

  const source = 'https://old.example/private/42';
  test('an address in the label of a use of an inert definition is replaced', async () => {
    await expect(run(`[${source}][doc]\n\n[doc]: ${source}`)).resolves.toBe('`参照先不明`\n\n');
    await expect(run(`![${source}][img]\n\n[img]: ${source}`)).resolves.toBe('`参照先不明`\n\n');
  });

  test('an address in the identifier or a use of a kept definition stops, an ordinary one does not', async () => {
    const targets = { '/old/a': guide };
    await expect(code('[x][/old/a]\n\n[/old/a]: /old/a', { targets })).resolves.toBe('source-address-visible');
    await expect(run('[x][old-a]\n\n[old-a]: /old/a', { targets })).resolves.toBe(`[x][old-a]\n\n[old-a]: ${to}`);
  });

  test.each([
    ['one unused definition', '[d]: /nowhere'],
    ['several definitions', '[a]: /nowhere\n\n[b]: /elsewhere\n'],
    ['a BOM before the definition', '\uFEFF[d]: /nowhere'],
  ])('a body left empty by removing %s is the fixed sentence', async (_name, body) => {
    const revision = await prepared(body);
    expect(revision.body).toBe('*This source revision has no body.*\n');
    expect(revision.bodyConversion).toBe('none');
  });
});

describe('everything outside the replaced ranges is byte identical (AC-10)', () => {
  const links: Array<[string, string, string]> = [
    ['inline', '[手順](/old)', `[手順](${to})`],
    ['wiki', '[[/old|手順]]', `[手順](${to})`],
    ['html', '<a href="/old">手順</a>', '<a href="/imports/guide">手順</a>'],
    ['mention', '@oldname', '@alice'],
    ['image', '![図](old.png)', `![図](<${FILE}>)`],
    ['inert', '[手順](/nowhere)', '`手順`'],
  ];
  const contexts: Array<[string, (link: string) => string]> = [
    ['CRLF', (l) => `# 見出し\r\n\r\ntext ${l} text\r\n  \r\nnext\r\n`],
    ['CR', (l) => `a\r\rb ${l}\rc\r`],
    ['BOM', (l) => `\uFEFF${l}\n\n\ttab\n`],
    ['table', (l) => `| a \\| b | c |\n|:--|--:|\n| \`x\\|y\` | ${l.replace('|', '\\|')} |\n| \\\\ | z |\n`],
    ['code blocks', (l) => `\`\`\`js\n[x](old)\n<a href="/x">\n\`\`\`\n\n~~~\n@nobody [[y]]\n~~~\n\n    indented <b>\n\n\`inline [z](w)\` ${l}\n`],
    ['nested quotes and lists', (l) => `> > - one\n> >   ${l}\n> >\n> > 1. two\n\n- [ ] task\n  > quote\n`],
    ['HTML', (l) => `<details>\n<summary>s</summary>\n\n${l}\n\n</details>\n<!-- c -->\n\n<span data-x="1">y</span></font >\n`],
    ['emoji and combining characters', (l) => `👨‍👩‍👧 :smile: e\u0301 か\u3099 ${l} 🇯🇵 が\n`],
    ['Japanese punctuation', (l) => `「${l}」、次の行。\n\u3000全角空白\u3000${l}\u3000\n`],
  ];

  describe.each(contexts)('%s', (_context, context) => {
    test.each(links)('%s link', async (_link, before, after) => {
      const revision = await prepared(context(before), { targets: TARGETS });
      expect(Buffer.from(revision.body, 'utf8').equals(Buffer.from(context(after), 'utf8'))).toBe(true);
    });
  });

  test('the same address in several places is rewritten in each place only', async () => {
    await expect(run('[a](/old) `[a](old)` [b](/old)\n')).resolves.toBe(`[a](${to}) \`[a](old)\` [b](${to})\n`);
  });

  test('every replacement names the text it replaces, and only those ranges differ', () => {
    const body = '\uFEFF| 🇯🇵 |\r\n|---|\r\n| [手順](/old) <a href="/old">x</a> |\r\n';
    const input = buildInput(body, { targets: TARGETS });
    const rewritten = rewriteImportedBody(input, enumerateBodyRewriteSites(body));
    let at = 0;
    let out = '';
    for (const { start, end, before, after } of rewritten.replacements) {
      expect(body.slice(start, end)).toBe(before);
      expect(start).toBeGreaterThanOrEqual(at);
      out += body.slice(at, start) + after;
      at = end;
    }
    expect(out + body.slice(at)).toBe(rewritten.body);
  });
});

describe('the rewritten body is read again (AC-11, AC-25)', () => {
  const tamper = (body: string, change: (rewritten: BodyRewrite) => Partial<BodyRewrite>): void => {
    const inventory = enumerateBodyRewriteSites(body);
    const rewritten = rewriteImportedBody(buildInput(body, { targets: TARGETS }), inventory);
    expect(() => verifyBodyRewrite(body, inventory, rewritten)).not.toThrow();
    expect(() => verifyBodyRewrite(body, inventory, { ...rewritten, ...change(rewritten) })).toThrow('body-rewrite-mismatch');
  };
  const edit =
    (from: string, into: string) =>
    ({ body }: BodyRewrite): Partial<BodyRewrite> => ({ body: body.replace(from, into) });

  test('refuses a change outside the ranges', () => {
    tamper('a [x](/old) b', edit('a ', 'A '));
  });

  test('refuses an added, lost or different destination', () => {
    tamper('[x](/old) b', ({ destinations }) => ({ destinations: [] as typeof destinations }));
    tamper('[x](/old) b', ({ destinations }) => ({ destinations: [...destinations, ...destinations] }));
    tamper('[x](/old) b', ({ destinations }) => ({ destinations: destinations.map((d) => ({ ...d, address: '/elsewhere' })) }));
    tamper('[x][d]\n\n[d]: /old', ({ destinations }) => ({ destinations: destinations.map((d) => ({ ...d, referenceUses: [] })) }));
  });

  test.each([
    ['a label that would join a backtick before it', '`a`[x](/nowhere)', '`a` [x](/nowhere)', '`a` `x`'],
    ['a definition followed by an indented line', '[d]: /nowhere\n    code', '[d]: /nowhere\n\ntext', '\n\ntext'],
  ])('stops on %s, and not on its ordinary neighbour', async (_name, stops, passes, expected) => {
    await expect(code(stops)).resolves.toBe('body-rewrite-mismatch');
    await expect(run(passes)).resolves.toBe(expected);
  });

  const F = '<iframe src="https://old.example/p" title="t"></iframe>';
  const E = '[y](https://docs.example.org/)';
  const inert = { targets: { 'https://old.example/p': 'inert' as const } };

  test.each([
    ['at the start of a line', `${F}\n**x** ${E}`, `<div>t</div>\n**x** ${E}`],
    ['in a quote', `> ${F}\n**x** ${E}`, `> <div>t</div>\n**x** ${E}`],
    ['in a list', `- ${F}\n  **x** ${E}`, `- <div>t</div>\n  **x** ${E}`],
    ['inside an HTML block line', `<div>\nx ${F} y\n</div>\n\n**x** ${E}`, `<div>\nx <span>t</span> y\n</div>\n\n**x** ${E}`],
    ['in an HTML table', `<table><tr><td>${F}</td></tr></table>\n**x** ${E}`, `<table><tr><td><span>t</span></td></tr></table>\n**x** ${E}`],
    ['over several lines', `<iframe\n  src="https://old.example/p"\n  title="t">\n</iframe>\n**x** ${E}`, `<div>t</div>\n**x** ${E}`],
  ])('an inert iframe %s keeps what follows', async (_name, body, expected) => {
    await expect(run(body, inert)).resolves.toBe(expected);
  });

  test('stops on an iframe with content, or one whose lines carry quote markers', async () => {
    await expect(code('<iframe src="https://old.example/p">fallback</iframe>', inert)).resolves.toBe('body-rewrite-mismatch');
    await expect(code('> <iframe src="https://old.example/p"\n> ></iframe>', inert)).resolves.toBe('body-rewrite-mismatch');
    await expect(run('<iframe src="https://old.example/p">  </iframe>', inert)).resolves.toBe('<div>参照先不明</div>');
  });
});

describe('backlink candidates and metadata (AC-12, AC-24)', () => {
  test.each([
    ['a path in code', '`[/path]`', '`[path]`'],
    ['a bare bracket path', '[/path]', '[path]'],
    ['an end tag of no HTML element', '</Sandbox> [y](/old)', '</span> [y](/old)'],
    ['a link written in code', '`[x](/other)`', '`[x](other)`'],
  ])('stops on %s, and not on its neighbour', async (_name, stops, passes) => {
    await expect(code(stops)).resolves.toBe('body-rewrite-mismatch');
    await expect(code(passes)).resolves.toMatch(/^prepared/);
  });

  test.each(['<a>x</a>', '<span>x</span>', '<details></details>', '<i></font >', '`</div>`'])('does not stop on %s', async (body) => {
    await expect(code(body)).resolves.toMatch(/^prepared/);
  });

  test('candidates use the spelling of every origin', async () => {
    const body = '`https://wiki.example:443/other`';
    const input = { backlinkOrigins: ['https://wiki.example:443'], targetOrigins: ['https://wiki.example'] };
    await expect(code(body, { input })).resolves.toBe('body-rewrite-mismatch');
    await expect(code('`https://other.example/other`', { input })).resolves.toMatch(/^prepared/);
    await expect(code('`https://wiki.example/other`', { input: { backlinkOrigins: [], targetOrigins: ['https://wiki.example'] } })).resolves.toBe(
      'body-rewrite-mismatch',
    );
  });
});

describe('a source address left in the text (AC-23)', () => {
  const source = 'https://old.example/42';
  test.each([
    ['the text of an HTML link', `<p><a href="${source}">${source}</a></p>`, `<p><a href="/imports/guide">${source}</a></p>`],
    ['the alt of an HTML image', '<img src="/old.png" alt="/old.png">', `<img src="${FILE}" alt="/old.png">`],
    ['a title inside a link', `<a href="${source}"><b title="${source}">b</b></a>`, `<a href="/imports/guide"><b title="${source}">b</b></a>`],
    ['the label of a reference use', `[${source}][x]\n\n[x]: ${source}`, `[${source}][x]\n\n[x]: ${to}`],
    ['an identifier', `[y][${source}]\n\n[${source}]: ${source}`, `[y][${source}]\n\n[${source}]: ${to}`],
    ['a label that cannot be matched to its text', '[see **/old**](/old)', `[see **/old**](${to})`],
  ])('%s stops, or stays and is counted', async (_name, body, expected) => {
    const targets = { [source]: guide };
    await expect(code(body, { targets })).resolves.toBe('source-address-visible');
    const revision = await prepared(body, { ...keep, targets: { ...TARGETS, ...targets } });
    expect(revision.body).toBe(expected);
    expect(revision.contribution.sourceAddressesKept).toBe(1);
  });

  test('an address that is itself a link inside an HTML link is rewritten, so none is left', async () => {
    const body = `<a href="${source}">${source}</a>`;
    await expect(run(body, { targets: { [source]: guide } })).resolves.toBe(`<a href="/imports/guide">[/imports/guide](${to})</a>`);
  });

  test('a longer path, or a wiki link label, does not stop', async () => {
    await expect(run('<a href="/old">/older</a>')).resolves.toBe('<a href="/imports/guide">/older</a>');
    await expect(run('[[/old|see /old]]')).resolves.toBe(`[see 参照先不明](${to})`);
  });
});

describe('the alt of an image the page shows as text only (AC-23)', () => {
  test.each([
    ['its own address', '<img src="mailto:a@old.example" alt="mailto:a@old.example">'],
    ['the address of another link', '<img src="#x" alt="see /old"> [y](/old)'],
  ])('%s', async (_name, body) => {
    await expect(code(body)).resolves.toBe('source-address-visible');
    const revision = await prepared(body, { ...keep, targets: TARGETS });
    expect(revision.contribution.sourceAddressesKept).toBe(1);
  });

  test('another alt does not stop', async () => {
    await expect(run('<img src="mailto:a@old.example" alt="図">')).resolves.toBe('<img  alt="図">');
  });
});

describe('which spellings are addresses (AC-26, AC-28)', () => {
  test('a slash alone and a longer path are not matched', async () => {
    await expect(run('[TCP/IP](/)', { targets: { '/': guide } })).resolves.toBe(`[TCP/IP](${to})`);
    await expect(run('[/older](/old)')).resolves.toBe(`[/older](${to})`);
    await expect(run('[x](/old$1)', { targets: { '/old$1': guide } })).resolves.toBe(`[x](${to})`);
  });

  test('a longer label that matches only in normalization is replaced as a whole', async () => {
    const targets = { '/%E3%81%8C': guide };
    await expect(run('[see /\u304B\u3099 now](/%E3%81%8C)', { targets })).resolves.toBe(`[参照先不明](${to})`);
    await expect(run('[see /\u304B now](/%E3%81%8C)', { targets })).resolves.toBe(`[see /\u304B now](${to})`);
  });

  test('a label spelled differently only in normalization is not left', async () => {
    const nfd = '/か\u3099';
    const nfc = nfd.normalize('NFC');
    const encoded = `/${encodeURIComponent(nfc.slice(1))}`;
    await expect(run(`[${nfd}](${encoded})`, { targets: { [encoded]: guide, [nfc]: guide } })).resolves.toBe(`[参照先不明](${to})`);
  });
});

describe('time grows with the length, not its square', () => {
  const unit = '[a](/old) <a href="/old">b</a> [c][d] @oldname [[/old|e]] [f](/nowhere)\n\n';
  const measure = async (count: number): Promise<number> => {
    const input = buildInput(`${unit.repeat(count)}[d]: /old\n`, { targets: TARGETS });
    const started = performance.now();
    const result = await prepareImportedRevision(input);
    const elapsed = performance.now() - started;
    expect(result.kind).toBe('prepared');
    return elapsed;
  };

  test('over many identical links', async () => {
    await measure(50);
    const small = await measure(100);
    const large = await measure(800);
    // 8 times the length; a quadratic pass would take about 64 times as long.
    expect(large).toBeLessThan(Math.max(small, 50) * 32);
  }, 60_000);
});

it('keeps the revision ref of the input', async () => {
  expect((await prepared('x')).ref).toBe(REVISION_REF);
});

describe('definitions across parser profiles, and missing tokens (AC-9)', () => {
  // With math the first definition is inside the formula block, so the second one wins there.
  const body = '$$\n\n[d]: /first\n\n$$\n\n[d]: /old\n\n[x][d]';

  test('stops when a use would have to be treated two ways', async () => {
    await expect(code(body, { targets: { '/first': 'inert' } })).resolves.toBe('body-rewrite-mismatch');
  });

  test('does not stop when both definitions keep the use', async () => {
    await expect(code(body, { targets: { '/first': guide } })).resolves.toMatch(/^prepared/);
  });

  test('a title whose place cannot be told stops only when it has to be removed', async () => {
    const body = (title: string) => `> <a href="/old" title="${title}\n> x">t</a>`;
    await expect(code(body('/old'))).resolves.toBe('import.link.unlocated_destination');
    await expect(run(body('old'))).resolves.toBe(`> <a href="/imports/guide" title="old\n> x">t</a>`);
  });
});

describe('the attachment id a viewer reads (AC-5, AC-6)', () => {
  test.each([
    ['Markdown', '[a](old.pdf)', `[a](<${FILE}>)`],
    ['HTML', '<a href="old.pdf">a</a>', `<a href="${FILE}">a</a>`],
    ['a reference', '[a][d]\n\n[d]: old.pdf', `[a][d]\n\n[d]: <${FILE}>`],
  ])('matches for %s', async (_name, body, expected) => {
    await expect(run(body)).resolves.toBe(expected);
  });

  test('an iframe is checked against every target origin', async () => {
    const input = { targetOrigins: ['https://a.example', 'https://b.example', 'https://c.example'] };
    const iframe = (origin: string) => `<iframe src="${origin}/p"></iframe>`;
    await expect(code(iframe('https://c.example'), { input, targets: { 'https://c.example/p': 'external' } })).resolves.toBe('link-decision-missing');
    await expect(run(iframe('https://d.example'), { input })).resolves.toBe(iframe('https://d.example'));
  });
});

describe('conversions that stop, each beside one that does not (AC-6, AC-7, AC-8, AC-11)', () => {
  test.each<[string, string, InputOptions, string, string, InputOptions]>([
    [
      'an iframe planned as a page',
      '<iframe src="https://old.example/p"></iframe>',
      { targets: { 'https://old.example/p': guide } },
      'link-decision-missing',
      '<iframe src="https://video.example.org/p"></iframe>',
      {},
    ],
    [
      'a page path with a literal "+"',
      '[x](/old)',
      { targets: { '/old': { page: '/imports/a+b' } } },
      'body-rewrite-mismatch',
      '[x](/old)',
      { targets: { '/old': { page: '/imports/a b&<c>' } } },
    ],
    [
      'an attachment id a viewer cannot read',
      '[x](old.pdf)',
      { targets: { 'old.pdf': { attachment: 'not-an-id' } } },
      'body-rewrite-mismatch',
      '[x](old.pdf)',
      {},
    ],
    [
      'an external label holding the address of another link',
      '[/nowhere](https://docs.example.org/) [x](/nowhere)',
      {},
      'source-address-visible',
      '[/nowhere-else](https://docs.example.org/) [x](/nowhere)',
      {},
    ],
    [
      'an object id of this wiki written in code',
      '`https://wiki.example/0123456789abcdef01234567`',
      {},
      'body-rewrite-mismatch',
      '`https://other.example/0123456789abcdef01234567`',
      {},
    ],
    [
      'a second href that would take the place of a removed one',
      '<a href="/nowhere" href="/old">x</a>',
      {},
      'body-rewrite-mismatch',
      '<a href="/old" href="/old">x</a>',
      {},
    ],
    ['a written link that would swallow the text after it', '[[/old|a]](x)', {}, 'body-rewrite-mismatch', '[[/old|a]] (x)', {}],
    ['inline code that would join the code after it', '[a](/nowhere)`b`', {}, 'body-rewrite-mismatch', '[a](/nowhere) `b`', {}],
    ['a "$" that would become math', '[$](/nowhere) and $', {}, 'body-rewrite-mismatch', '[$](/nowhere) and x', {}],
  ])('stops on %s', async (_name, stops, stopOptions, expected, passes, passOptions) => {
    await expect(code(stops, stopOptions)).resolves.toBe(expected);
    await expect(code(passes, passOptions)).resolves.toMatch(/^prepared/);
  });

  test('a mention can only point at a person', () => {
    const input = buildInput('@oldname', { targets: TARGETS });
    const inventory = enumerateBodyRewriteSites('@oldname');
    const page = { kind: 'page' as const, ref: 'page/guide' as never, path: '/imports/guide', fragment: null };
    const links = input.links.map((link) => ({ ...link, target: page }));
    expect(() => rewriteImportedBody({ ...input, links }, inventory)).toThrow('link-decision-missing');
    expect(() => rewriteImportedBody(input, inventory)).not.toThrow();
  });

  test('a relative address is never kept as an external link', async () => {
    const targets = { 'docs/a': 'external' as const };
    await expect(code('[x](docs/a)', { targets, approve: false })).resolves.toBe('link-decision-missing');
    await expect(run('[x](docs/a)', { targets })).resolves.toBe('`x`');
  });

  test('a person is the planned one, not the source user of the same name', async () => {
    const revision = await prepared('@alice', { targets: { alice: { person: 'bob' } } });
    expect(revision.body).toBe('@bob');
    expect(revision.meta.mentions).toEqual([{ username: 'bob' }]);
  });

  test('attachments of the same name on different pages keep their own files', async () => {
    const other = 'abcdefabcdefabcdefabcdef';
    const targets: Record<string, TargetSpec> = { 'other/old.pdf': { attachment: other, name: 'a2' } };
    await expect(run('[a](old.pdf) [b](other/old.pdf)', { targets })).resolves.toBe(`[a](<${FILE}>) [b](</api/attachments/${other}>)`);
  });

  test('the listing must have one site for every link', () => {
    const input = buildInput('[x](/old)', { targets: TARGETS });
    expect(() => rewriteImportedBody(input, enumerateBodyRewriteSites('[x](/old) [y](/old)'))).toThrow('body-rewrite-mismatch');
    expect(() => rewriteImportedBody(input, enumerateBodyRewriteSites('a [x](/old)'))).toThrow('body-rewrite-mismatch');
    expect(() => rewriteImportedBody(input, enumerateBodyRewriteSites('[x](/old)'))).not.toThrow();
  });
});

describe('the checks on a rewritten body (AC-10, AC-11)', () => {
  const rewrite = (body: string) => {
    const input = buildInput(body, { targets: TARGETS });
    const inventory = enumerateBodyRewriteSites(body);
    const rewritten = rewriteImportedBody(input, inventory);
    return { input, inventory, rewritten };
  };

  /** Writes something more at the end of the first replacement, consistently with its record. */
  const extend = (body: string, added: string): (() => void) => {
    const { inventory, rewritten } = rewrite(body);
    expect(() => verifyBodyRewrite(body, inventory, rewritten)).not.toThrow();
    const [first, ...rest] = rewritten.replacements;
    const at = first.start + first.after.length;
    const changed = {
      ...rewritten,
      body: rewritten.body.slice(0, at) + added + rewritten.body.slice(at),
      replacements: [{ ...first, after: first.after + added }, ...rest],
    };
    return () => verifyBodyRewrite(body, inventory, changed);
  };

  test.each([
    ['a mention', ' @bob'],
    ['an autolink', ' www.example.org'],
    ['a code block', '\n\n```\na\n```'],
    ['a table', '\n\n| a |\n|---|\n| b |'],
    ['emphasis', ' *a*'],
  ])('refuses %s created at the edge of a replacement', (_name, added) => {
    expect(extend('[x](/old)', added)).toThrow('body-rewrite-mismatch');
  });

  test('refuses the same destination at another position', () => {
    const { inventory, rewritten } = rewrite('[x](/old) b');
    const destinations = rewritten.destinations.map((d) => ({ ...d, location: { ...d.location, start: d.location.start + 1 } }));
    expect(() => verifyBodyRewrite('[x](/old) b', inventory, { ...rewritten, destinations })).toThrow('body-rewrite-mismatch');
  });

  test.each<[string, string, Partial<BodyRewrite['displays'][number]>]>([
    ['label', '[/old](/old)', { label: 'other' }],
    ['title', '[x](/old "t")', { title: 'other' }],
    ['identifier', '[x][d]\n\n[d]: /old', { identifier: 'other' }],
    ['inline code', '[x](/nowhere)', { label: 'other' }],
    ['frame text', '<iframe src="https://old.example/p" title="t"></iframe>', { label: 'other' }],
  ])('refuses another %s than the expected one', (_name, body, change) => {
    const input = buildInput(body, { targets: { ...TARGETS, 'https://old.example/p': 'inert' } });
    const inventory = enumerateBodyRewriteSites(body);
    const rewritten = rewriteImportedBody(input, inventory);
    expect(() => verifyBodyRewrite(body, inventory, rewritten)).not.toThrow();
    const [first, ...rest] = rewritten.displays.filter((display) => !display.removed && (change.identifier === undefined || display.identifier !== null));
    const displays = [{ ...first, ...change }, ...rest];
    expect(() => verifyBodyRewrite(body, inventory, { ...rewritten, displays })).toThrow('body-rewrite-mismatch');
  });

  test.each<[string, string, (entry: BodyRewriteInventory['rendered'][number]) => object]>([
    ['a label', '[x](/old)', (entry) => (entry.tagName === null ? { text: 'other' } : {})],
    ['an alt that became text', '<a href="/old">p <img src="/nowhere" alt="図"></a>', (entry) => (entry.tagName === 'img' ? { alt: 'other' } : {})],
    ['text beside an image that became text', '<a href="/old">p <img src="/nowhere" alt="図"></a>', (entry) => (entry.text === 'p ' ? { text: 'q ' } : {})],
    ['an image beside one that became text', '[![図](/nowhere.png)![絵](/old.png)][d]\n\n[d]: /old', (entry) => (entry.alt === '絵' ? { alt: 'other' } : {})],
  ])('refuses %s that is not the one the source showed', (_name, body, change) => {
    const { inventory, rewritten } = rewrite(body);
    expect(() => verifyBodyRewrite(body, inventory, rewritten)).not.toThrow();
    const rendered = inventory.rendered.map((entry) => ({ ...entry, ...change(entry) }));
    expect(() => verifyBodyRewrite(body, { ...inventory, rendered }, rewritten)).toThrow('body-rewrite-mismatch');
  });

  test('refuses a table whose cells are not where the source had them', () => {
    const body = '| a |\n|---|\n| [x](/old) |';
    const { inventory, rewritten } = rewrite(body);
    expect(() => verifyBodyRewrite(body, inventory, rewritten)).not.toThrow();
    const tables = inventory.tables.map((table) => ({
      ...table,
      rows: table.rows.map((row) => ({ ...row, cells: row.cells.map((cell) => ({ ...cell, start: cell.start + 1 })) })),
    }));
    expect(() => verifyBodyRewrite(body, { ...inventory, tables }, rewritten)).toThrow('body-rewrite-mismatch');
  });

  test.each<[string, Record<string, unknown>]>([
    ['a wiki link', { wikiLinks: ['x'] }],
    ['a raw-space link', { rawSpaceLinks: ['/a b'] }],
    ['a mention nobody planned', { mentions: [{ username: 'mallory' }] }],
    ['a relative link to another page', { relativeLinks: ['./other'] }],
  ])('refuses metadata with %s', (_name, meta) => {
    const { input, rewritten } = rewrite('[x](/old) @oldname');
    expect(() => verifyPreparedDestinations(input, rewritten, { mentions: [{ username: 'alice' }] })).not.toThrow();
    expect(() => verifyPreparedDestinations(input, rewritten, meta)).toThrow('body-rewrite-mismatch');
  });
});

describe('time grows with the length for many identical inert iframes', () => {
  const F = '<iframe src="https://old.example/p"></iframe>';
  const inert = { targets: { 'https://old.example/p': 'inert' as const } };

  test.each([
    ['one per line', `${F}\n\n`],
    ['all on one line', `x ${F} `],
  ])(
    '%s',
    (_name, unit) => {
      const measure = (count: number): number => {
        const input = buildInput(unit.repeat(count), inert);
        const inventory = enumerateBodyRewriteSites(input.revision!.body);
        const started = performance.now();
        rewriteImportedBody(input, inventory);
        return performance.now() - started;
      };
      measure(200);
      const small = measure(1600);
      const large = measure(12_800);
      // 8 times the length; scanning the body for each iframe takes about 50 times as long.
      expect(large).toBeLessThan(Math.max(small, 30) * 24);
    },
    120_000,
  );
});
