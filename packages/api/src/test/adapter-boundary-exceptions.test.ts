import { readFileSync } from 'node:fs';
import path from 'node:path';

const API_ROOT = path.join(__dirname, '..', '..');
const exceptions: Array<{ file: string; removeWhen: string }> = JSON.parse(
  readFileSync(path.join(API_ROOT, 'eslint-rules', 'adapter-import-exceptions.json'), 'utf8'),
);

const BOUNDARY_IMPORT = /(?:from|import|require)\s*\(?\s*['"](?:src\/(?:repository|adapters)\/mongoose|(?:\.\.?\/)+(?:repository|adapters)\/mongoose)\//;

describe('adapter import boundary exceptions', () => {
  it('lists exactly the three known files', () => {
    expect(exceptions.map((e) => e.file).sort()).toEqual(['src/models/backlink.ts', 'src/models/comment.ts', 'src/util/page-response.ts']);
  });

  it.each(exceptions)('$file states when to remove the exception', ({ removeWhen }) => {
    expect(removeWhen.trim().length).toBeGreaterThan(0);
  });

  it.each(exceptions)('$file still imports a Mongoose implementation directory (remove the exception once it does not)', ({ file }) => {
    expect(readFileSync(path.join(API_ROOT, file), 'utf8')).toMatch(BOUNDARY_IMPORT);
  });
});
