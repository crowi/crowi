import { readFileSync } from 'node:fs';

/**
 * Pin the installed `@hocuspocus/server` unload path that `AuthorizedHocuspocus.shouldUnloadDocument` relies on. That
 * override keeps an unload to the document instance registered under its name, which only holds while upstream asks
 * `shouldUnloadDocument(document)` synchronously right before it removes the registry entry by name. This package's
 * Jest cannot load `@hocuspocus/server` (its `crossws` dependency is ESM-only), so the compiled source is read instead.
 */
describe('Hocuspocus 4 unloadDocument (installed version pin)', () => {
  const source = readFileSync(require.resolve('@hocuspocus/server'), 'utf8');
  const body = source.match(/async unloadDocument\(document\)\s*\{([\s\S]*?)\n\t\}/)?.[1] ?? '';

  it('checks shouldUnloadDocument when the unload starts', () => {
    expect(body).toMatch(/const documentName = document\.name;\s*if \(!this\.shouldUnloadDocument\(document\)\) return;/);
  });

  it('checks shouldUnloadDocument again immediately before removing the registry entry by name', () => {
    expect(body).toMatch(/if \(!this\.shouldUnloadDocument\(document\)\) return;\s*this\.documents\.delete\(documentName\);/);
    expect(body.match(/this\.documents\.delete\(/g)).toHaveLength(1);
  });
});
