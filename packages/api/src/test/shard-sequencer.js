const fs = require('node:fs');
const path = require('node:path');
const Sequencer = require('@jest/test-sequencer').default;

const TEST_DECLARATION = /^\s*(?:it|test)(?:\.\w+)*\s*[(`]/gm;

// The number of declared tests stands in for a file's duration. It follows the time the api files take far better than
// jest's own split by path hash, and unlike a list of measured durations it cannot go stale. The 1 is the cost of
// loading a file, which also spreads files whose tests are all generated.
const weigh = (source) => 1 + (source.match(TEST_DECLARATION)?.length ?? 0);

class ShardSequencer extends Sequencer {
  shard(tests, { shardIndex, shardCount }) {
    const weighed = tests.map((test) => ({
      test,
      // Relative and with `/`, so every machine breaks ties the same way.
      file: path.relative(test.context.config.rootDir, test.path).split(path.sep).join('/'),
      weight: weigh(fs.readFileSync(test.path, 'utf8')),
    }));
    weighed.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

    const shards = Array.from({ length: shardCount }, () => ({ weight: 0, tests: [] }));
    for (const { test, weight } of weighed) {
      const lightest = shards.reduce((best, shard) => (shard.weight < best.weight ? shard : best));
      lightest.weight += weight;
      lightest.tests.push(test);
    }
    return shards[shardIndex - 1].tests;
  }
}

module.exports = ShardSequencer;
