import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a CommonJS module jest loads by path
const ShardSequencer = require('./shard-sequencer');

// Tests per file: a few heavy files among many light ones.
const COUNTS = [120, 80, 75, 40, 30, 22, 15, 9, 8, 8, 5, 4, 3, 2, 1, 1, 0, 0];

describe('ShardSequencer.shard', () => {
  let rootDir: string;
  let tests: { path: string; context: { config: { rootDir: string } } }[];

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowi-shard-'));
    tests = COUNTS.map((count, i) => {
      const file = path.join(rootDir, `file-${i}.test.ts`);
      fs.writeFileSync(file, "  it('x', () => {});\n".repeat(count));
      return { path: file, context: { config: { rootDir } } };
    });
  });

  afterAll(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const split = (input: typeof tests, shardCount: number): string[][] => {
    const sequencer = new ShardSequencer({ contexts: [], globalConfig: {} });
    return Array.from({ length: shardCount }, (_, i) => sequencer.shard(input, { shardIndex: i + 1, shardCount }).map((test: { path: string }) => test.path));
  };

  it.each([1, 2, 3, 4])('puts every file in exactly one of %i shards', (shardCount) => {
    expect(split(tests, shardCount).flat().sort()).toEqual(tests.map((test) => test.path).sort());
  });

  it('does not depend on the order jest lists the files in', () => {
    const reordered = [...tests].reverse();
    reordered.push(...reordered.splice(0, 7));

    expect(split(reordered, 3)).toEqual(split(tests, 3));
  });

  it('balances the number of tests across the shards', () => {
    const loads = split(tests, 2).map((files) => files.reduce((sum, file) => sum + COUNTS[tests.findIndex((test) => test.path === file)], 0));

    expect(Math.abs(loads[0] - loads[1])).toBeLessThanOrEqual(0.05 * Math.max(...loads));
  });
});
