import { type BodyDestination, encodeBundleRef, ImportBundleError, type RevisionRecord, sha256Hex, validateBodyDestinations } from '@crowi/import-contract';

import { convertBlocks } from './blocks';
import { linkBody, type ReferenceContext, resolveNotionEvidence } from './evidence';
import { renderRowProperties } from './properties';
import { block, context, rt, target, uuid } from './test-fixtures';
import { joinMarkdown } from './text';
import type { EntityKey, NotionTarget } from './types';

const PAGE = uuid(1);
const DATABASE = uuid(2);
const SOURCE = uuid(3);
const UNKNOWN = uuid(9);
const hex = (id: string) => id.replace(/-/g, '');

const pageRef = encodeBundleRef('page', 'p');
const databaseRef = encodeBundleRef('page', 'd');
const sourceRef = encodeBundleRef('page', 's');
const attachment = encodeBundleRef('attachment', 'derived:abc');

const references: ReferenceContext = {
  targets: new Map<EntityKey, NotionTarget>([
    [`page:${PAGE}`, target('Same title', 'p', 'https://team.example.com/wiki/Same-title#top')],
    [`database:${DATABASE}`, target('Same title', 'd')],
    [`data_source:${SOURCE}`, target('Source', 's')],
  ]),
  attachments: new Set([attachment]),
  isGenerated: () => true,
};

const destination = (address: string) => ({ address }) as BodyDestination;
const resolve = (address: string, context_: ReferenceContext = references) => resolveNotionEvidence(destination(address), context_);
const source = (...candidates: string[]) => ({ type: 'source', candidates });

describe('evidence', () => {
  test.each<[string, unknown]>([
    [`notion:page/${PAGE}`, source(pageRef)],
    [`notion:database/${DATABASE}`, source(databaseRef)],
    [`notion:data-source/${SOURCE}`, source(sourceRef)],
    [`notion:user/${UNKNOWN}`, source(encodeBundleRef('person', UNKNOWN))],
    [`notion:attachment/${attachment.slice('attachment/'.length)}`, source(attachment)],
    ['notion:attachment/other', source()],
    [`notion:page/${UNKNOWN}`, source()],
    [`notion:page/${DATABASE}`, source()],
    ['notion:comment/x', source()],
    [`https://www.notion.so/team/Some-title-${hex(PAGE)}`, source(pageRef)],
    [`https://notion.so/${PAGE}?pvs=4#block`, source(pageRef)],
    [`https://app.notion.com/p/${hex(DATABASE).toUpperCase()}/`, source(databaseRef)],
    [`https://www.notion.so/${hex(SOURCE)}?v=1`, source(sourceRef)],
    [`https://www.notion.so/Same-title-${hex(UNKNOWN)}`, source()],
    ['https://www.notion.so/product', { type: 'external' }],
    [`https://other.example.com/${hex(PAGE)}`, { type: 'external' }],
    ['https://team.example.com/wiki/Same-title', source(pageRef)],
    ['https://team.example.com/wiki/Same-title#section', source(pageRef)],
    ['https://team.example.com/wiki/Same%20title', { type: 'external' }],
    ['mailto:a@example.com', { type: 'external' }],
    ['tel:+8100', { type: 'external' }],
    [`/Some-title-${hex(PAGE)}`, source()],
    ['relative', source()],
    ['https:relative', source()],
    ['javascript:alert(1)', source()],
    ['ftp://example.com/x', source()],
    ['Same title', source()],
  ])('%s', (address, expected) => {
    expect(resolve(address)).toEqual(expected);
  });

  test('gives no candidate to a notion: URL this package did not write', () => {
    const context_ = { ...references, isGenerated: () => false };
    expect(resolve(`notion:page/${PAGE}`, context_)).toEqual(source());
    expect(resolve(`NOTION:page/${PAGE}`, context_)).toEqual(source());
  });
});

const revision = (body: string): RevisionRecord => ({
  kind: 'revision',
  ref: encodeBundleRef('revision', 'r'),
  page: pageRef,
  author: null,
  ordinal: 0,
  date: null,
  dateKnown: false,
  current: true,
  body,
  bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
  historicalAccess: null,
});

describe('the links of a body', () => {
  const converted = () => {
    const ctx = context({ targets: references.targets });
    const properties = renderRowProperties(
      {
        pageId: PAGE,
        title: [],
        archived: false,
        values: new Map([['r', { id: 'r', type: 'relation', relation: [{ id: PAGE }] }]]),
        incomplete: new Set(),
      },
      [{ id: 'r', name: '😀 [r]' }],
      ctx,
    );
    const blocks = convertBlocks(
      [
        block('paragraph', { rich_text: [...rt('😀𠮷 '), ...rt('out', {}, 'https://example.com/a?q=1#f'), ...rt(' and '), ...rt('missing', {}, '/x')] }),
        block('image', { type: 'file', file: { url: 'https://files.example.test/i.png' } }),
        block('bulleted_list_item', { rich_text: rt('self', {}, '#anchor') }),
      ],
      ctx,
    );
    return joinMarkdown([properties, blocks], ctx.limits);
  };

  test('are all returned at their UTF-16 positions and pass validation', () => {
    const joined = converted();
    const body = `\uFEFF${joined.body}`;
    const attachments = new Set(joined.files.map((f) => f.ref));
    const result = linkBody(revision(body), joined.written, { ...references, attachments });

    expect(result.references.map((r) => r.address)).toEqual(joined.written.map((w) => w.address));
    expect(result.references.map((r) => body.slice(r.start, r.end))).toEqual([
      `[${uuid(1) && 'Same title'}](<notion:page/${PAGE}>)`,
      '[out](<https://example.com/a?q=1#f>)',
      '[missing](</x>)',
      expect.stringMatching(/^!\[i\.png\]\(<notion:attachment\//),
      '[self](<#anchor>)',
    ]);
    expect(result.links.map((l) => l.classification.type)).toEqual(['source', 'external', 'unresolved', 'source', 'source']);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['import.link.unresolved_not_found']);
    expect(() => validateBodyDestinations(revision(body), result.links)).not.toThrow();
  });

  test('refuses a body whose destinations are not the written ones', () => {
    const { body, written } = converted();
    const code = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as ImportBundleError).code;
      }
      return 'no failure';
    };
    const link = (text: string, list: typeof written) => code(() => linkBody(revision(text), list, references));
    expect(link(body, written.slice(1))).toBe('import.link.destination_mismatch');
    expect(link(body, [...written, { address: 'x' }])).toBe('import.link.destination_mismatch');
    expect(link(body, [written[1], written[0], ...written.slice(2)])).toBe('import.link.destination_mismatch');
    expect(link(`${body}\n\nhttps://unprotected.example.com`, written)).toBe('import.link.destination_mismatch');
    expect(link(`${body}\n\n@someone`, written)).toBe('import.link.destination_mismatch');
  });

  test('takes a body someone else wrote, trusting only the generated destinations', () => {
    const body = `[theirs](notion:page/${PAGE})\n\n[ours](<notion:page/${PAGE}>)`;
    const at = body.indexOf('[ours]');
    const result = linkBody(revision(body), null, { ...references, isGenerated: (d) => d.location.start >= at });
    expect(result.links.map((l) => l.classification.type)).toEqual(['unresolved', 'source']);
  });

  test('a link a user wrote with the notion scheme gets no candidate', () => {
    const ctx = context();
    const { body, written } = convertBlocks([block('paragraph', { rich_text: rt('x', {}, `notion:page/${PAGE}`) })], ctx);
    expect(written).toEqual([]);
    expect(linkBody(revision(body), written, references).links).toEqual([]);
  });
});
