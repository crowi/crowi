import { IMPORT_LIMITS, sha256Hex } from '@crowi/import-contract';
import { MongoCacheStorage } from 'src/renderer/cache';
import * as mentionResolve from 'src/renderer/core/mention-resolve';
import * as pipeline from 'src/renderer/pipeline';
import { RendererRegistryImpl } from 'src/renderer/registry';
import * as serialize from 'src/renderer/serialize';
import {
  blockedCode,
  buildInput,
  DATE,
  digest,
  hex,
  type InputOptions,
  prepared,
  REVISION_REF,
  revisionDecision,
  type TargetSpec,
} from 'src/test/import-body-input';
import * as sizeGuard from 'src/util/revision-size-guard';
import { type BodyPreparationInput, type BodyPreparationIssue, matchesPreparedBody, parseBodyContributions, prepareImportedRevision } from './body-preparation';

// A copy of the limits, so that a test can lower the body limit instead of building 8 MiB bodies.
jest.mock('@crowi/import-contract', () => {
  const actual = jest.requireActual('@crowi/import-contract');
  return { ...actual, IMPORT_LIMITS: { ...actual.IMPORT_LIMITS } };
});

const limits = IMPORT_LIMITS as unknown as { bodyBytes: number };
const REAL_BODY_LIMIT = limits.bodyBytes;
const lowerLimit = (bytes: number): void => {
  limits.bodyBytes = bytes;
};
afterEach(() => lowerLimit(REAL_BODY_LIMIT));

const guide: TargetSpec = { page: '/imports/guide' };
const TARGETS = { '/old': guide };

const issueOf = async (input: BodyPreparationInput): Promise<BodyPreparationIssue> => {
  const result = await prepareImportedRevision(input);
  if (result.kind !== 'blocked') throw new Error(`prepared ${JSON.stringify(result.revision.body)}`);
  return result.issue;
};

const EMPTY_NOTE = '*This source revision has no body.*\n';
const HELPER = '*This page contains imported pages.*\n';
const HEADER = '*This source revision could not be converted. The original text is shown below.*\n';

describe('the plan values are kept (AC-1)', () => {
  test('ids, author, dates, parent and sequence come from the plan', async () => {
    const revision = await prepared('[x](/old)', { targets: TARGETS });
    expect(revision).toMatchObject({
      ref: REVISION_REF,
      revisionId: hex(100),
      authorId: hex(103),
      createdAt: DATE,
      dateKnown: true,
      parentRevisionId: hex(99),
      sequence: 3,
      format: 'markdown',
      contentType: 'markdown',
      type: 'snapshot',
    });
    expect((await prepared('[x](/old)', { targets: TARGETS, plan: { revisionId: hex(200), parentRevisionId: null } })).revisionId).toBe(hex(200));
  });

  test('a source date planned as unknown is accepted, an invented or different date is not', async () => {
    const createdAt = '2030-01-01T00:00:00.000Z';
    expect((await prepared('x', { plan: { dateKnown: false, createdAt } })).createdAt).toBe(createdAt);
    await expect(blockedCode('x', { plan: { createdAt } })).resolves.toBe('body-input-mismatch');
    await expect(blockedCode('x', { revision: { date: null, dateKnown: false } })).resolves.toBe('body-input-mismatch');
  });
});

describe('the input must agree with the sealed records (AC-2)', () => {
  const body = '[x](/old) [y](/old)';
  const input = () => buildInput(body, { targets: TARGETS });
  const firstLink = (change: (link: BodyPreparationInput['links'][number]) => object): BodyPreparationInput => {
    const base = input();
    return { ...base, links: [{ ...base.links[0], ...change(base.links[0]) } as never, base.links[1]] };
  };

  test.each<[string, () => BodyPreparationInput]>([
    ['another revision', () => ({ ...input(), revisionPlan: { ...input().revisionPlan, ref: 'revision/other' as never } })],
    ['another digest', () => ({ ...input(), revisionPlan: { ...input().revisionPlan, sourceBodyDigest: digest('other') } })],
    ['another size', () => ({ ...input(), revisionPlan: { ...input().revisionPlan, sourceBodyBytes: 1 } })],
    ['an unselected revision', () => ({ ...input(), revisionPlan: { ...input().revisionPlan, selected: false as never } })],
    ['links out of order', () => ({ ...input(), links: [...input().links].reverse() })],
    ['a repeated link', () => ({ ...input(), links: [input().links[0], input().links[0]] })],
    ['another location', () => firstLink(({ plan }) => ({ plan: { ...plan, location: { ...plan.location, start: 1 } } }))],
    ['another destination digest', () => firstLink(({ plan }) => ({ plan: { ...plan, destinationDigest: digest('other') } }))],
    ['an excluded revision', () => firstLink(({ plan }) => ({ plan: { ...plan, disposition: 'excluded-revision' } }))],
  ])('blocks %s', async (_name, make) => {
    expect((await issueOf(make())).code).toBe('body-input-mismatch');
  });

  test('keeps the code of the record check for a missing or extra record', async () => {
    const base = input();
    expect((await issueOf({ ...base, links: base.links.slice(1) })).code).toBe('import.link.missing_destination');
    const other = buildInput('[x](/old) [y](/old) [z](/old)', { targets: TARGETS }).links[2];
    expect((await issueOf({ ...base, links: [...base.links, other] })).code).toBe('import.link.extra_destination');
  });

  test('a target that contradicts the classification is refused, the planned one is not', async () => {
    const wrong = firstLink(({ target }) => ({ target: { ...target, ref: 'page/other' } }));
    expect((await issueOf(wrong)).code).toBe('link-decision-missing');
    await expect(prepareImportedRevision(input())).resolves.toMatchObject({ kind: 'prepared' });
  });

  test('a diagnostic must be the one of the link', async () => {
    const base = buildInput('[x](/nowhere)');
    await expect(prepareImportedRevision(base)).resolves.toMatchObject({ kind: 'prepared' });
    const moved = { ...base, diagnostics: base.diagnostics.map((d) => ({ ...d, location: { ...d.location!, start: 1 } })) };
    expect((await issueOf(moved)).code).toBe('body-input-mismatch');
    const stale = { ...base, decisions: base.decisions.map((d) => ({ ...d, scopeDigest: digest('stale') })) };
    expect(await issueOf(stale)).toMatchObject({ code: 'link-decision-missing', diagnosticId: base.diagnostics[0].id, offset: 0 });
  });

  test('a link around an image overlaps it, and one beside it does not', async () => {
    await expect(blockedCode('[![a](/a.png)](/old)', { targets: TARGETS })).resolves.toBe('import.link.overlap');
    await expect(blockedCode('![a](https://docs.example.org/a.png) [b](/old)', { targets: TARGETS })).resolves.toMatch(/^prepared/);
  });
});

describe('empty, whitespace and helper bodies (AC-13)', () => {
  test.each([
    ['empty', ''],
    ['whitespace', ' \r\n\t\n'],
  ])('writes the fixed sentence for a %s revision, with its approval only', async (conversion, body) => {
    const approved = await prepared(body, { decisions: [revisionDecision('empty-body', body)] });
    expect(approved).toMatchObject({ body: EMPTY_NOTE, bodyConversion: conversion, sourceBodyDigest: digest(body) });
    await expect(blockedCode(body)).resolves.toBe('empty-body-decision');
    await expect(blockedCode(body, { plan: { bodyConversion: 'none' } })).resolves.toBe('body-input-mismatch');
  });

  test('the same sentence written in the source is an ordinary body', async () => {
    expect(await prepared(EMPTY_NOTE)).toMatchObject({ body: EMPTY_NOTE, bodyConversion: 'none' });
    expect((await prepared('x')).body).toBe('x');
  });

  const helper = (change: Partial<BodyPreparationInput['revisionPlan']> = {}): BodyPreparationInput => ({
    ...buildInput(HELPER, { plan: { ref: 'helper/revision/root', pageRef: 'helper/root', sourceOrdinal: null, bodyConversion: 'helper', ...change } }),
    revision: null,
  });

  test('the helper revision is fixed text, and only that', async () => {
    const result = await prepareImportedRevision(helper());
    expect(result).toMatchObject({ kind: 'prepared', revision: { body: HELPER, bodyConversion: 'helper' } });
    expect((await issueOf(helper({ ref: REVISION_REF }))).code).toBe('body-input-mismatch');
    expect((await issueOf(helper({ sourceBodyDigest: digest('x') }))).code).toBe('body-input-mismatch');
    await expect(blockedCode('x', { plan: { bodyConversion: 'helper' } })).resolves.toBe('body-input-mismatch');
  });
});

describe('size limits (AC-14)', () => {
  test('accepts the limit and refuses one byte more, counting bytes', async () => {
    lowerLimit(30);
    await expect(blockedCode('a'.repeat(30))).resolves.toMatch(/^prepared/);
    await expect(blockedCode('あ'.repeat(10))).resolves.toMatch(/^prepared/);
    expect(await issueOf(buildInput(`${'あ'.repeat(10)}a`))).toMatchObject({ code: 'body-too-large', observed: 31, limit: 30, originalBodyAvailable: false });
  });

  test('the real limit is checked before anything is parsed', async () => {
    const atLimit = 'a'.repeat(IMPORT_LIMITS.bodyBytes);
    // A wrong digest stops after the size check, so the body at the limit is not parsed.
    const input = (body: string) => ({ ...buildInput('x'), revision: { ...buildInput('x').revision!, body } });
    expect((await issueOf(input(atLimit))).code).toBe('body-input-mismatch');
    expect((await issueOf(input(`${atLimit}a`))).code).toBe('body-too-large');
  });

  test('a rewrite that grows past the limit stops before the metadata is computed', async () => {
    const body = '[x](/old)';
    const input = buildInput(body, { targets: TARGETS });
    lowerLimit(body.length);
    const metadata = jest.spyOn(pipeline, 'runCoreMetadata');
    expect(await issueOf(input)).toMatchObject({ code: 'body-too-large', observed: '[x](</imports/guide>)'.length });
    expect(metadata).not.toHaveBeenCalled();
  });

  test('a body and metadata over the document budget stop', async () => {
    jest.spyOn(sizeGuard, 'validateRevisionBodyMetaBudget').mockReturnValue({ withinBudget: false, bytes: 16_000_000 });
    expect(await issueOf(buildInput('# x'))).toMatchObject({ code: 'body-meta-too-large', observed: 16_000_000, originalBodyAvailable: true });
    jest.restoreAllMocks();
    await expect(blockedCode('# x')).resolves.toMatch(/^prepared/);
  });
});

describe('only core metadata is used (AC-17)', () => {
  test('no plugin, resolver, cache, network or AST serializer is reached', async () => {
    const forbidden = () => {
      throw new Error('forbidden');
    };
    const spies = [
      jest.spyOn(RendererRegistryImpl.prototype, 'getRegisteredNodeTypes').mockImplementation(forbidden),
      jest.spyOn(RendererRegistryImpl.prototype, 'getNodeRenderers').mockImplementation(forbidden),
      jest.spyOn(mentionResolve, 'makeMentionResolve').mockImplementation(forbidden),
      jest.spyOn(MongoCacheStorage.prototype, 'get').mockImplementation(forbidden),
      jest.spyOn(globalThis, 'fetch').mockImplementation(forbidden),
      jest.spyOn(pipeline, 'runPipeline').mockImplementation(forbidden),
      jest.spyOn(serialize, 'serializeMdast').mockImplementation(forbidden),
    ];
    const body = '```ts\nconst a = 1;\n```\n\n![x](https://docs.example.org/a.png) @alice\n\nhttps://docs.example.org/';
    await expect(prepared(body)).resolves.toMatchObject({ body: body });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('failures are codes and references only (AC-18)', () => {
  const SECRET = 'sekrit-marker';

  test.each<[string, () => BodyPreparationInput]>([
    ['a conversion failure', () => buildInput(`\`[/${SECRET}]\``)],
    ['a missing approval', () => buildInput(`[${SECRET}](/nowhere)`, { approve: false })],
    ['an address left', () => buildInput(`<a href="/${SECRET}">/${SECRET}</a>`)],
    ['an unexpected error', () => buildInput(SECRET, { input: { links: undefined as never } })],
  ])('%s carries nothing of the body', async (_name, make) => {
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map((level) => jest.spyOn(console, level));
    const issue = await issueOf(make());
    expect(JSON.stringify(issue)).not.toContain(SECRET);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  test('an unexpected error has a fixed code', async () => {
    jest.spyOn(pipeline, 'runCoreMetadata').mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await issueOf(buildInput('x'))).toMatchObject({ code: 'body-prepare-failed', originalBodyAvailable: true });
  });
});

describe('contribution (AC-19, AC-22)', () => {
  const body = '## a\n\n[to](#a) [x](/old)';
  const make = (options: InputOptions = {}) => buildInput(body, { targets: TARGETS, ...options });
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === 'object') for (const child of Object.values(value)) deepFreeze(child);
    return Object.freeze(value);
  };

  test('is the same for the same input, also concurrently and after other revisions', async () => {
    const input = deepFreeze(make());
    const first = await prepared(body, { targets: TARGETS });
    const [a, b] = await Promise.all([prepareImportedRevision(input), prepareImportedRevision(input)]);
    await prepared('[other](/old)', { targets: TARGETS });
    expect(a).toEqual(b);
    expect(a).toMatchObject({ kind: 'prepared', revision: { contribution: first.contribution } });
    expect(first.contribution).toEqual({
      ref: REVISION_REF,
      bodySha256: sha256Hex(Buffer.from(first.body)),
      bodyBytes: Buffer.byteLength(first.body),
      metadataWithinBudget: true,
      metaSha256: digest(JSON.stringify(first.meta)),
      includeLoopback: false,
      backlinkOriginsSha256: digest('["https://wiki.example"]'),
      fragments: [{ link: first.links[0].ref, anchorId: 'a', targetRevision: REVISION_REF }],
      sourceAddressesKept: 0,
    });
  });

  test('matches only the same contribution and links', async () => {
    const revision = await prepared(body, { targets: TARGETS });
    const { contribution, links } = revision;
    expect(matchesPreparedBody(revision, contribution, links)).toBe(true);
    const changes = {
      ref: 'revision/r9',
      bodySha256: digest('x'),
      bodyBytes: 1,
      metaSha256: digest('x'),
      includeLoopback: true,
      backlinkOriginsSha256: digest('x'),
      fragments: [],
      sourceAddressesKept: 1,
    };
    for (const [field, value] of Object.entries(changes)) {
      expect(matchesPreparedBody(revision, { ...contribution, [field]: value }, links)).toBe(false);
    }
    expect(matchesPreparedBody(revision, contribution, [...links].reverse())).toBe(false);
    expect(matchesPreparedBody(revision, contribution, links.slice(1))).toBe(false);
    expect(matchesPreparedBody(revision, contribution, [{ ...links[0], disposition: 'inert' }, links[1]])).toBe(false);
  });

  test('parses strictly', async () => {
    const { contribution } = await prepared(body, { targets: TARGETS });
    expect(parseBodyContributions([contribution])).toEqual([contribution]);
    const [fragment] = contribution.fragments;
    for (const bad of [
      { ...contribution, links: [] },
      { ...contribution, sourceAddressesKept: undefined },
      { ...contribution, bodyBytes: 0 },
      { ...contribution, bodyBytes: IMPORT_LIMITS.bodyBytes + 1 },
      { ...contribution, fragments: [fragment, fragment] },
      { ...contribution, fragments: [{ ...fragment, anchorId: '_r_1_' }] },
    ]) {
      expect(() => parseBodyContributions([bad])).toThrow();
    }
  });
});

describe('the original text in a code block (AC-30, AC-32)', () => {
  const original = (body: string, options: InputOptions = {}) =>
    prepared(body, { targets: { '/old': 'inert' }, decisions: [revisionDecision('original-body', body)], ...options });

  test.each([
    ['LF', 'a\n[/path] [x](/old)\nb'],
    ['CRLF', 'a\r\nb\r\n'],
    ['CR', 'a\rb\r'],
    ['two final newlines', 'a\n\n'],
    ['a BOM', '\uFEFFa'],
    ['NUL and tab', 'a\u0000\tb'],
    ['combining characters', 'か\u3099 e\u0301'],
    ['long backtick runs and tildes', '`````\nx\n`````\n~~~\ny\n~~~'],
    ['math', '$$\nx\n$$ $y$'],
    ['HTML and paths', '<div>\n</Sandbox> <a href="/old">x</a>\n</div>'],
  ])('keeps %s byte for byte', async (_name, body) => {
    const revision = await original(body);
    const fence = /^`+/.exec(revision.body.slice(HEADER.length + 1))![0];
    const head = `${HEADER}\n${fence}\n`;
    const tail = `\n${fence}\n`;
    expect(revision.body.startsWith(head) && revision.body.endsWith(tail)).toBe(true);
    expect(Buffer.from(revision.body.slice(head.length, -tail.length)).equals(Buffer.from(body))).toBe(true);
    expect(revision.viewableHeadingAnchors).toEqual([]);
    expect(revision.contribution.fragments).toEqual([]);
    expect(revision.links.every((link) => link.disposition === 'inert')).toBe(true);
  });

  test('counts the links whose address stays', async () => {
    const revision = await original('[x](/old) @someone [y](/old)', { targets: { '/old': 'inert', someone: 'inert' } });
    expect(revision.contribution.sourceAddressesKept).toBe(2);
  });

  test('accepts the limit and refuses one byte more', async () => {
    const body = 'a'.repeat(100);
    const size = Buffer.byteLength((await original(body)).body);
    lowerLimit(size);
    await expect(original(body)).resolves.toMatchObject({ bodyConversion: 'none' });
    lowerLimit(size - 1);
    await expect(original(body)).rejects.toThrow('body-too-large');
  });

  test('requires every link to be inert and approved, and a non-empty revision', async () => {
    const body = '[x](/old)';
    const decisions = [revisionDecision('original-body', body)];
    const rewritten = buildInput(body, { targets: TARGETS, decisions });
    expect((await issueOf(rewritten)).code).toBe('body-input-mismatch');
    const unapproved = buildInput(body, { targets: { '/old': 'inert' }, approve: false, decisions });
    expect((await issueOf(unapproved)).code).toBe('body-input-mismatch');
    await expect(blockedCode('', { decisions: [revisionDecision('original-body', ''), revisionDecision('empty-body', '')] })).resolves.toBe(
      'body-input-mismatch',
    );
  });
});

describe('the issue says when the original text can be kept (AC-31)', () => {
  test('a failed check does not switch by itself, and offers it', async () => {
    const result = await issueOf(buildInput('[/path]'));
    expect(result).toMatchObject({ code: 'body-rewrite-mismatch', originalBodyAvailable: true });
  });

  test('is offered when a place cannot be told', async () => {
    const result = await issueOf(buildInput('> <a href="/old" title="/old\n> x">t</a>', { targets: TARGETS }));
    expect(result).toMatchObject({ code: 'import.link.unlocated_destination', originalBodyAvailable: true });
  });

  test('is not offered for the helper, an empty body, or an input error', async () => {
    expect((await issueOf(buildInput('x', { plan: { ref: 'revision/other' as never } }))).originalBodyAvailable).toBeUndefined();
    jest.spyOn(pipeline, 'runCoreMetadata').mockImplementation(() => {
      throw new Error('boom');
    });
    const empty = await issueOf(buildInput('', { decisions: [revisionDecision('empty-body', '')] }));
    expect(empty).toMatchObject({ code: 'body-prepare-failed', originalBodyAvailable: false });
    const helper = {
      ...buildInput(HELPER, { plan: { ref: 'helper/revision/root', bodyConversion: 'helper' } }),
      revision: null,
    };
    expect((await issueOf(helper)).originalBodyAvailable).toBe(false);
  });

  test('is not offered when the kept form would also be too large, or was already chosen', async () => {
    lowerLimit(30);
    expect(await issueOf(buildInput('[/path]'))).toMatchObject({ code: 'body-rewrite-mismatch', originalBodyAvailable: false });
    lowerLimit(REAL_BODY_LIMIT);
    jest.spyOn(sizeGuard, 'validateRevisionBodyMetaBudget').mockReturnValue({ withinBudget: false, bytes: 16_000_000 });
    const chosen = buildInput('# x', { decisions: [revisionDecision('original-body', '# x')] });
    expect(await issueOf(chosen)).toMatchObject({ code: 'body-meta-too-large', originalBodyAvailable: false });
  });
});

type Link = BodyPreparationInput['links'][number];

/** The input with its first link changed. */
const changeLink = (input: BodyPreparationInput, change: (link: Link) => object): BodyPreparationInput => ({
  ...input,
  links: [{ ...input.links[0], ...change(input.links[0]) } as Link, ...input.links.slice(1)],
});
const changePlan = (input: BodyPreparationInput, plan: object): BodyPreparationInput => changeLink(input, (link) => ({ plan: { ...link.plan, ...plan } }));
const changeTarget = (input: BodyPreparationInput, target: object): BodyPreparationInput => changeLink(input, () => ({ target }));

describe('every input check beside the input it accepts (AC-2, AC-7)', () => {
  const resolved = () => buildInput('[x](/old)', { targets: TARGETS });
  const unresolved = () => buildInput('[x](/nowhere)');
  const external = () => buildInput('[x](https://docs.example.org/)');
  const person = () => buildInput('[x](/people/42)', { targets: { '/people/42': { person: 'alice' } } });
  const ownPage = (path: string) => buildInput('[x](/old)', { targets: { '/old': { page: path, id: 'p1' } } });
  const anchored = () => buildInput('[x](/old#top)', { targets: { '/old#top': { page: '/imports/guide', anchor: 'top', revision: 'revision/r2' as never } } });
  const dropped = () => buildInput('[x](/old#top)', { targets: { '/old#top': guide } });
  const changeDiagnostic = (change: object): BodyPreparationInput => {
    const base = unresolved();
    return { ...base, diagnostics: base.diagnostics.map((diagnostic) => ({ ...diagnostic, ...change })) };
  };
  const changeRevision = (change: object): BodyPreparationInput => {
    const base = resolved();
    return { ...base, revision: { ...base.revision!, ...change } };
  };
  // The ref the plan carries for /imports/guide, so that a row is refused by the condition it names and not by the ref.
  const GUIDE_REF = resolved().links[0].plan.targetRef;
  const pageTarget = { kind: 'page', ref: GUIDE_REF, path: '/imports/guide', fragment: null };
  const anchoredTarget = (anchorId: string) => () => changeTarget(anchored(), { ...pageTarget, fragment: fragment(anchorId) });
  const fragment = (anchorId: string) => ({ anchorId, targetRevision: 'revision/r2' });

  test.each<[string, string, () => BodyPreparationInput, () => BodyPreparationInput]>([
    ['a plan for another link', 'body-input-mismatch', () => changePlan(resolved(), { ref: 'link/other' }), resolved],
    ['a plan for another revision', 'body-input-mismatch', () => changePlan(resolved(), { revision: 'revision/other' }), resolved],
    ['another classification', 'body-input-mismatch', () => changePlan(resolved(), { classification: 'external' }), resolved],
    ['another target than the source one', 'body-input-mismatch', () => changePlan(resolved(), { targetRef: 'page/other' }), resolved],
    ['a diagnostic on a resolved link', 'body-input-mismatch', () => changePlan(resolved(), { diagnosticId: 'link:x' }), resolved],
    ['a target on an unresolved link', 'body-input-mismatch', () => changePlan(unresolved(), { targetRef: 'page/guide' }), unresolved],
    ['another diagnostic id', 'body-input-mismatch', () => changePlan(unresolved(), { diagnosticId: 'link:x' }), unresolved],
    ['a missing diagnostic', 'body-input-mismatch', () => ({ ...unresolved(), diagnostics: [] }), unresolved],
    ['a diagnostic of another revision', 'body-input-mismatch', () => changeDiagnostic({ sourceRef: 'revision/other' }), unresolved],
    ['a diagnostic that asks no decision', 'body-input-mismatch', () => changeDiagnostic({ disposition: 'excluded' }), unresolved],
    [
      'a record of another revision',
      'body-input-mismatch',
      () => changeLink(resolved(), ({ record }) => ({ record: { ...record, revision: 'revision/other' } })),
      resolved,
    ],
    ['a revision of another page', 'body-input-mismatch', () => changeRevision({ page: 'page/other' }), resolved],
    ['another ordinal', 'body-input-mismatch', () => changeRevision({ ordinal: 1 }), resolved],
    ['a record digest that is not of the body', 'body-input-mismatch', () => changeRevision({ bodySha256: digest('other') }), resolved],
    [
      'links on a blank body',
      'body-input-mismatch',
      () => ({ ...buildInput(' '), links: resolved().links }),
      () => buildInput(' ', { decisions: [revisionDecision('empty-body', ' ')] }),
    ],
    ['an inert plan with a target', 'link-decision-missing', () => changeTarget(unresolved(), pageTarget), unresolved],
    [
      'an unresolved link planned as rewritten',
      'link-decision-missing',
      () => changePlan(changeTarget(unresolved(), pageTarget), { disposition: 'rewrite' }),
      unresolved,
    ],
    [
      'a retained link with another address',
      'link-decision-missing',
      () => changeTarget(external(), { kind: 'external', url: 'https://docs.example.org/b' }),
      external,
    ],
    ['a retained link with a page', 'link-decision-missing', () => changeTarget(external(), pageTarget), external],
    [
      'a rewrite to an external address',
      'link-decision-missing',
      () => changeTarget(resolved(), { kind: 'external', url: 'https://docs.example.org/' }),
      resolved,
    ],
    ['a rewrite to nothing', 'link-decision-missing', () => changeTarget(resolved(), { kind: 'inert' }), resolved],
    [
      'a target of another kind than its ref',
      'link-decision-missing',
      () => changeTarget(person(), { kind: 'page', ref: person().links[0].plan.targetRef, path: '/imports/guide', fragment: null }),
      person,
    ],
    ['this page under another path', 'body-input-mismatch', () => ownPage('/imports/elsewhere'), () => ownPage('/imports/here')],
    [
      'a fragment the source does not have',
      'link-decision-missing',
      () => changeTarget(resolved(), { ...pageTarget, fragment: fragment('a') }),
      () => changeTarget(resolved(), pageTarget),
    ],
    ['an empty anchor', 'link-decision-missing', anchoredTarget(''), anchoredTarget('top')],
    ['a reserved anchor', 'link-decision-missing', anchoredTarget('_r_1_'), anchoredTarget('r_1_')],
    ['a lost fragment planned as rewritten', 'link-decision-missing', () => changeTarget(anchored(), pageTarget), anchoredTarget('top')],
    [
      'a dropped fragment that is kept',
      'link-decision-missing',
      () => changeTarget(dropped(), { ...pageTarget, fragment: fragment('top') }),
      () => changeTarget(dropped(), pageTarget),
    ],
  ])('refuses %s', async (_name, expected, stops, passes) => {
    expect((await issueOf(stops())).code).toBe(expected);
    await expect(prepareImportedRevision(passes())).resolves.toMatchObject({ kind: 'prepared' });
  });

  test.each<[string, (input: BodyPreparationInput) => BodyPreparationInput]>([
    ['another conversion', (input) => ({ ...input, revisionPlan: { ...input.revisionPlan, bodyConversion: 'none' } })],
    ['an unselected plan', (input) => ({ ...input, revisionPlan: { ...input.revisionPlan, selected: false as never } })],
    ['another size', (input) => ({ ...input, revisionPlan: { ...input.revisionPlan, sourceBodyBytes: 1 } })],
    ['links', (input) => ({ ...input, links: resolved().links })],
  ])('refuses the helper revision with %s', async (_name, change) => {
    const helper: BodyPreparationInput = {
      ...buildInput(HELPER, { plan: { ref: 'helper/revision/root', pageRef: 'helper/root', sourceOrdinal: null, bodyConversion: 'helper' } }),
      revision: null,
    };
    expect((await issueOf(change(helper))).code).toBe('body-input-mismatch');
    await expect(prepareImportedRevision(helper)).resolves.toMatchObject({ kind: 'prepared' });
  });

  test('a decision added to the same array is seen by the next call', async () => {
    const input = buildInput('[x](/nowhere)', { approve: false });
    const decisions = [...input.decisions];
    const shared = { ...input, decisions };
    expect((await issueOf(shared)).code).toBe('link-decision-missing');
    decisions.push(...buildInput('[x](/nowhere)').decisions);
    await expect(prepareImportedRevision(shared)).resolves.toMatchObject({ kind: 'prepared' });
  });
});
