import { ImportBundleError, ImportDiagnosticSchema, linkBodyDestinations, sourceDiagnostic } from './index';
import { revision } from './test-fixtures';

const record = revision('p1', 0, true, 'a [x](https://e.test/1) ![y](https://e.test/2)');
const external = () => ({ type: 'external' }) as const;

describe('linkBodyDestinations', () => {
  test('lists, classifies and validates every destination', () => {
    const linked = linkBodyDestinations(record, [{ address: 'https://e.test/1' }, { address: 'https://e.test/2' }], external);
    expect(linked.references.map((reference) => reference.address)).toEqual(['https://e.test/1', 'https://e.test/2']);
    expect(record.body.slice(linked.references[0].start, linked.references[0].end)).toContain('https://e.test/1');
    expect(linked.links).toHaveLength(2);
    expect(linkBodyDestinations(record, null, external).links).toEqual(linked.links);
  });

  test('refuses what differs from the written destinations', () => {
    for (const written of [
      [],
      [{ address: 'https://e.test/1' }],
      [{ address: 'https://e.test/2' }, { address: 'https://e.test/1' }],
      [{ address: 'https://e.test/1' }, { address: 'https://e.test/2' }, { address: 'https://e.test/3' }],
    ]) {
      let caught: unknown;
      try {
        linkBodyDestinations(record, written, external);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ImportBundleError);
      expect((caught as ImportBundleError).code).toBe('import.link.destination_mismatch');
    }
  });
});

describe('sourceDiagnostic', () => {
  const input = {
    suffix: 'body_conversion',
    subject: 'body-conversion',
    sourceRef: record.ref,
    sourceLocation: '0/1',
    detailKey: 'x',
    message: 'Fixed.',
    information: 'missing',
    conversion: { kind: 'lost', policy: 'visible-text' },
  } as const;

  test('is a valid diagnostic with one id per subject, place and detail', () => {
    const diagnostic = sourceDiagnostic('confluence', { ...input, sourceRef: input.sourceRef as never });
    expect(ImportDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
    expect(diagnostic.code).toBe('import.confluence.body_conversion');
    expect(diagnostic.id).toMatch(/^confluence:body_conversion:[0-9a-f]{64}$/);
    expect(sourceDiagnostic('confluence', { ...input, sourceRef: input.sourceRef as never }).id).toBe(diagnostic.id);
    expect(sourceDiagnostic('confluence', { ...input, sourceRef: input.sourceRef as never, detailKey: 'y' }).id).not.toBe(diagnostic.id);
  });

  test('without a source reference it concerns the selection', () => {
    const diagnostic = sourceDiagnostic('notion', { ...input, subject: 'body-conversion', sourceRef: null, sourceLocation: null });
    expect(diagnostic.scope).toBe('selection');
    expect('sourceRef' in diagnostic).toBe(false);
  });
});
