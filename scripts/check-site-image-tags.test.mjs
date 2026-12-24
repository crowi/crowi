import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { findRcImageRefs, findRunnerExampleProblems } from './check-site-image-tags.mjs';
import { cleanup, tmpDir, write } from './release-test-fixture.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-site-image-tags.mjs');
const run = (root) => spawnSync('node', [SCRIPT, '--root', root], { encoding: 'utf8' });

test('lists the rc references of the compose file and the docs with their lines, and exits 1', () => {
  const root = tmpDir('site-tags-');
  try {
    write(root, 'apps/crowi-site/public/compose.yaml', 'services:\n  app:\n    image: crowi/crowi:rc\n  web:\n    image: crowi/crowi-web:rc-slim\n');
    write(root, 'apps/crowi-site/content/docs/ja/x.mdx', 'text\n```yaml\nimage: crowi/crowi:rc   # full\n```\n');
    const refs = findRcImageRefs(root);
    assert.deepEqual(
      refs.map((r) => `${r.file}:${r.line} ${r.ref}`),
      ['apps/crowi-site/public/compose.yaml:3 crowi/crowi:rc', 'apps/crowi-site/public/compose.yaml:5 crowi/crowi-web:rc-slim', 'apps/crowi-site/content/docs/ja/x.mdx:3 crowi/crowi:rc'],
    );
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /apps\/crowi-site\/public\/compose\.yaml:3: crowi\/crowi:rc/);
  } finally {
    cleanup(root);
  }
});

test('latest and version tags pass, and words that merely contain rc are not references', () => {
  const root = tmpDir('site-tags-');
  try {
    write(root, 'apps/crowi-site/public/compose.yaml', 'image: crowi/crowi:latest\nimage: crowi/crowi:2.0.1\nimage: crowi/crowi:2.0.0-rc.4\nimage: crowi/crowi-web:latest-slim\n');
    write(root, 'apps/crowi-site/content/docs/en/y.mdx', 'see src/rc/index.ts and crowi/crowi:rcx and the `:rc` tag\n');
    assert.deepEqual(findRcImageRefs(root), []);
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    cleanup(root);
  }
});

test('a missing site directory is not an error', () => {
  const root = tmpDir('site-tags-');
  try {
    assert.equal(run(root).status, 0);
  } finally {
    cleanup(root);
  }
});

test('the README is scanned too, since it gives the same pull commands', () => {
  const root = tmpDir('site-tags-');
  try {
    write(root, 'README.md', '# Crowi\n\n```bash\ndocker pull crowi/crowi:rc\ndocker pull crowi/crowi-web:rc\n```\n');
    assert.deepEqual(
      findRcImageRefs(root).map((r) => `${r.file}:${r.line} ${r.ref}`),
      ['README.md:4 crowi/crowi:rc', 'README.md:5 crowi/crowi-web:rc'],
    );
  } finally {
    cleanup(root);
  }
});

test('reports a runner example that is outdated or cannot boot', () => {
  const root = tmpDir('site-tags-');
  const doc = 'apps/crowi-site/content/docs/en/operations/self-hosting.mdx';
  const defaults = { '@crowi/plugin-storage-local': '0.1.0', '@crowi/plugin-search-mongo': '0.1.0', '@crowi/plugin-mail-smtp': '0.1.0' };
  const example = (dependencies, image) => `text\n\`\`\`json title="package.json"\n${JSON.stringify({ dependencies })}\n\`\`\`\nThe set in the \`${image}\` image.\n`;
  try {
    for (const [name, version] of Object.entries({ '@crowi/api': '2.0.1', ...defaults })) write(root, `packages/${name.slice(7)}/package.json`, JSON.stringify({ name, version }));

    write(root, doc, example({ '@crowi/api': '2.0.1', ...defaults }, '2.0.1'));
    assert.deepEqual(findRunnerExampleProblems(root), []);
    assert.equal(run(root).status, 0);

    write(root, doc, example({ '@crowi/api': '2.0.0', ...defaults, '@crowi/plugin-mail-smtp': undefined }, '2.0.0'));
    assert.deepEqual(findRunnerExampleProblems(root), [
      `${doc}: @crowi/plugin-mail-smtp is missing, Crowi does not boot without it`,
      `${doc}: @crowi/api is 2.0.0, released is 2.0.1`,
      `${doc}: the note below the example names image 2.0.0, released is 2.0.1`,
    ]);
    assert.equal(run(root).status, 1);
  } finally {
    cleanup(root);
  }
});
