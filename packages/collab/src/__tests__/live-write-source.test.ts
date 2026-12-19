import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * A live write only touches a document that is already live: the engine's direct connections would try to materialise
 * one without an authenticated connection, and the limits are constants rather than operator settings.
 */
describe('AC-11: live write sources', () => {
  test.each(['live-write.ts', 'live-merge.ts'])('%s uses no direct connection and no environment variable', (file) => {
    const source = readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const forbidden of ['openDirectConnection', 'addDirectConnection', 'process.env']) expect(source).not.toContain(forbidden);
  });

  test('the diff library is a dependency', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies.diff).toBe('^9.0.0');
  });
});
