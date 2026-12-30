import { type BodyDestination, enumerateBodyDestinations } from './body-destinations';
import { canonicalJson, sha256Hex } from './canonical-json';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';
import { classifyBodyDestination, type LinkEvidence, type LinkSourceRef, validateBodyDestinations } from './link-classification';
import { ImportDiagnosticSchema, type LinkRecord, LinkRecordSchema, type RevisionRecord } from './schemas';
import { revision } from './test-fixtures';

const page = 'page/p2' as const;
const attachment = 'attachment/f1' as const;
const person = 'person/alice' as const;
const external: LinkEvidence = { type: 'external' };
const source = (...candidates: LinkSourceRef[]): LinkEvidence => ({ type: 'source', candidates });

const rev = (body: string): RevisionRecord => revision('p1', 0, true, body);

/** Classifies the only destination of `body` (or the one of `kind`). */
function classify(body: string, evidence: LinkEvidence, kind?: BodyDestination['kind']) {
  const record = rev(body);
  const destination = enumerateBodyDestinations(body).find((d) => !kind || d.kind === kind) as BodyDestination;
  return classifyBodyDestination(record, destination, evidence);
}

const classificationOf = (body: string, evidence: LinkEvidence) => classify(body, evidence).link.classification;

/** Valid records for `body`: every destination classified with `evidence`. */
function records(body: string, evidence: (d: BodyDestination) => LinkEvidence = () => external): LinkRecord[] {
  const record = rev(body);
  return enumerateBodyDestinations(body).map((d) => classifyBodyDestination(record, d, evidence(d)).link);
}

const validate = (body: string, links: LinkRecord[]): ImportBundleError | undefined => {
  try {
    validateBodyDestinations(rev(body), links);
    return undefined;
  } catch (error) {
    return error as ImportBundleError;
  }
};

describe('classifyBodyDestination', () => {
  it('keeps anchors into the same page on that page', () => {
    for (const body of ['[a](#intro)', '<a href="#intro">a</a>']) {
      expect(classify(body, external).link).toMatchObject({ classification: { type: 'source', ref: rev(body).page }, destination: { fragment: 'intro' } });
    }
    expect(classificationOf('![a](#x)', external)).toMatchObject({ type: 'unresolved' });
    expect(classify('[r]: #x\n\n![i][r]', source(attachment), 'definition').link.classification).toMatchObject({ type: 'unresolved' });
  });

  it('never classifies a broken wikilink as anything but unresolved', () => {
    expect(classificationOf('[[#anchor]]', source(page))).toMatchObject({ type: 'unresolved' });
    expect(classificationOf('[[name]]', source(page))).toMatchObject({ type: 'unresolved' });
  });

  it('decides a source from the candidate count and kind', () => {
    const codes = [source(), source(page, 'page/p3'), source(page, page)].map((evidence) => classify('[a](x)', evidence).diagnostic?.code);
    expect(codes).toEqual(['import.link.unresolved_not_found', 'import.link.unresolved_ambiguous', undefined]);
    expect(classificationOf('[a](x)', source(page))).toEqual({ type: 'source', ref: page });
    for (const [body, evidence] of [
      ['@alice', source(page)],
      ['![a](x)', source(page)],
      ['<img src="x">', source(person)],
      ['[r]: x\n\n![i][r] [l][r]', source(page)],
    ] as const) {
      expect(classify(body, evidence).diagnostic?.code).toBe('import.link.unresolved_unsupported');
    }
    expect(classificationOf('@alice', source(person))).toEqual({ type: 'source', ref: person });
    expect(classify('[r]: x\n\n![i][r] [l][r]', source(attachment), 'definition').link.classification).toEqual({ type: 'source', ref: attachment });
    // Unused and shadowed definitions are not used as images.
    expect(classificationOf('[r]: x', source(page))).toEqual({ type: 'source', ref: page });
  });

  it('keeps only absolute addresses external', () => {
    expect(classificationOf('[a](https://x.example/p)', external)).toEqual({ type: 'external', url: 'https://x.example/p' });
    expect(classificationOf('[a](tel:123)', external)).toEqual({ type: 'external', url: 'tel:123' });
    for (const address of ['relative', '/root', '//host/x', 'https:page', 'http:/x']) {
      expect(classify(`[a](${address})`, external).diagnostic?.code).toBe('import.link.unresolved_unsupported');
    }
    expect(classificationOf('@alice', external)).toMatchObject({ type: 'unresolved' });
    expect(classificationOf('[[/p]]', external)).toMatchObject({ type: 'unresolved' });
  });

  it.each([
    [source(), 'not_found', 'lost'],
    [source(page, 'page/p3'), 'ambiguous', 'lost'],
    [{ type: 'unresolved', reason: 'unsupported' } as LinkEvidence, 'unsupported', 'unsupported'],
    [{ type: 'unresolved', reason: 'unreadable' } as LinkEvidence, 'unreadable', 'unreadable'],
  ])('asks for a decision with a schema-valid diagnostic (%#)', (evidence, reason, conversion) => {
    const { link, diagnostic } = classify('[a](secret-target)', evidence);
    expect(LinkRecordSchema.safeParse(link).success).toBe(true);
    expect(ImportDiagnosticSchema.safeParse(diagnostic).success).toBe(true);
    expect(diagnostic).toMatchObject({
      code: `import.link.unresolved_${reason}`,
      disposition: 'requires-decision',
      decisionScope: 'target-plan',
      sourceRef: rev('[a](secret-target)').ref,
      conversion: { kind: conversion, policy: 'visible-text' },
    });
    expect(link.classification).toEqual({ type: 'unresolved', diagnostic: diagnostic?.id });
    expect(JSON.stringify(diagnostic)).not.toContain('secret-target');
  });

  it('derives the same ref and diagnostic id from the same input', () => {
    const first = classify('[a](x)', source());
    expect(classify('[a](x)', source())).toEqual(first);
    expect(first.link.ref).toMatch(/^link\/derived%3A[0-9a-f]{64}$/);
    expect(first.diagnostic?.id).toBe(`link:${first.link.ref.slice(-64)}`);
    const key = [rev('[a](x)').ref, first.link.location.start, first.link.location.end];
    expect(first.link.ref.slice(-64)).toBe(sha256Hex(canonicalJson(key, IMPORT_LIMITS.lineBytes - 1)));
  });
});

describe('validateBodyDestinations', () => {
  const body = '[a](https://x.example/p?q#f) `[c](/code)` @alice';
  const good = () => records(body, (d) => (d.kind === 'mention' ? source(person) : external));

  it('accepts exactly the destinations of the body, and a body without any', () => {
    expect(validate(body, good())).toBeUndefined();
    expect(validate('plain text', [])).toBeUndefined();
  });

  const edit = (change: (link: LinkRecord) => LinkRecord): LinkRecord[] => [change(good()[0]), good()[1]];

  it.each<[string, () => LinkRecord[]]>([
    ['import.link.missing_destination', () => [good()[0]]],
    ['import.link.extra_destination', () => [...good(), { ...good()[0], location: { start: 30, end: 40, unit: 'utf16' as const } }]],
    ['import.link.extra_destination', () => [...good(), good()[0]]],
    ['import.link.extra_destination', () => edit((link) => ({ ...link, revision: 'revision/other' }))],
    ['import.link.destination_mismatch', () => edit((link) => ({ ...link, location: { ...link.location, end: link.location.end - 1 } }))],
    ['import.link.destination_mismatch', () => edit((link) => ({ ...link, expectedText: 'other' }))],
    ['import.link.destination_mismatch', () => edit((link) => ({ ...link, destination: { ...link.destination, raw: 'x' } }))],
    ['import.link.destination_mismatch', () => edit((link) => ({ ...link, destination: { ...link.destination, query: null } }))],
    ['import.link.destination_mismatch', () => edit((link) => ({ ...link, destination: { ...link.destination, fragment: 'g' } }))],
    ['import.link.invalid_classification', () => edit((link) => ({ ...link, classification: { type: 'external', url: 'https://y.example/' } }))],
    ['import.link.invalid_classification', () => [good()[0], { ...good()[1], classification: { type: 'source', ref: page } }]],
  ])('rejects %s (%#)', (code, links) => {
    const error = validate(body, links());
    expect(error).toMatchObject({ code, context: { ref: rev(body).ref, offset: expect.any(Number) } });
    expect(`${error?.message} ${JSON.stringify(error?.context)}`).not.toContain('x.example');
  });

  it.each<[string, LinkRecord['classification']]>([
    ['![a](x)', { type: 'source', ref: page }],
    ['<img src="x">', { type: 'source', ref: page }],
    ['[r]: x\n\n![i][r]', { type: 'source', ref: person }],
    ['[r]: x\n[r]: y\n\n![i][r]', { type: 'source', ref: page }],
    ['[[name]]', { type: 'source', ref: page }],
    ['[a](#x)', { type: 'external', url: 'https://x.example/' }],
    ['[a](rel)', { type: 'external', url: 'rel' }],
  ])('rejects a classification that contradicts %j', (markdown, classification) => {
    const links = records(markdown, () => ({ type: 'unresolved', reason: 'unsupported' }));
    expect(validate(markdown, links)).toBeUndefined();
    expect(validate(markdown, [{ ...links[0], classification }, ...links.slice(1)])?.code).toBe('import.link.invalid_classification');
  });

  it('rejects overlapping destinations', () => {
    expect(validate('[![b](/img)](/to)', [])).toMatchObject({ code: 'import.link.overlap' });
  });

  it('reports an unlocatable destination with the revision', () => {
    expect(validate('&#64;alice', [])).toMatchObject({ code: 'import.link.unlocated_destination', context: { ref: rev('&#64;alice').ref, offset: 0 } });
  });
});
