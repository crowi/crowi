import type Crowi from 'src/crowi';
import { DEFAULT_WIKI_GUIDELINES, formatWikiGuidelinesBlock, resolveWikiGuidelines } from './wiki-guidelines';

const crowiWith = (ns: Record<string, unknown>) => ({ getConfig: () => ({ crowi: ns }) }) as unknown as Crowi;

describe('resolveWikiGuidelines', () => {
  it.each([
    ['key absent', {}],
    ['null', { 'app:wikiGuidelines': null }],
    ['empty string', { 'app:wikiGuidelines': '' }],
    ['whitespace only', { 'app:wikiGuidelines': ' \n\t ' }],
    ['non-string', { 'app:wikiGuidelines': 42 }],
  ])('falls back to the default for %s', (_label, ns) => {
    expect(resolveWikiGuidelines(crowiWith(ns))).toEqual({ guidelines: DEFAULT_WIKI_GUIDELINES, source: 'default' });
  });

  it('returns a non-blank stored string as custom, untrimmed', () => {
    expect(resolveWikiGuidelines(crowiWith({ 'app:wikiGuidelines': '  # Mine\n' }))).toEqual({ guidelines: '  # Mine\n', source: 'custom' });
  });
});

describe('formatWikiGuidelinesBlock', () => {
  it('fences the text between the policy markers', () => {
    const block = formatWikiGuidelinesBlock('body');
    expect(block).toContain('--- BEGIN WIKI POLICY ---\nbody\n--- END WIKI POLICY ---');
    expect(block).not.toContain('untrusted');
  });
});
