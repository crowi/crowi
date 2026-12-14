import assert from 'node:assert/strict';
import { test } from 'node:test';

import { insertReleaseRow, MAX_SUMMARY_CHARS, sectionFor, slugFor } from '../scripts/add-release-index-row.mjs';

const INDEX = ['# Releases', '', '| 版 | 日付 | 変更点 |', '|---|---|---|', '| [v2.0.0-alpha.25](/crowi/release/2026/10/22/alpha-25) | 2026-10-22 | 運用側の作業なし |', ''].join('\n');

const ROW = { version: 'v2.0.0-alpha.26', page: '/crowi/release/2026/10/24/alpha-26', date: '2026-10-24' };

test('inserts the new row above the newest existing row and changes nothing else', () => {
  const out = insertReleaseRow(INDEX, { ...ROW, summary: '依存更新: Next.js 16.4.3 ほか' });
  const before = INDEX.split('\n');
  const after = out.split('\n');
  assert.equal(after.length, before.length + 1);
  assert.equal(after[4], '| [v2.0.0-alpha.26](/crowi/release/2026/10/24/alpha-26) | 2026-10-24 | 依存更新: Next.js 16.4.3 ほか |');
  assert.deepEqual([...after.slice(0, 4), ...after.slice(5)], before);
});

test('accepts a summary of exactly the limit, counting Japanese characters as one each', () => {
  const summary = 'あ'.repeat(MAX_SUMMARY_CHARS);
  assert.ok(insertReleaseRow(INDEX, { ...ROW, summary }).includes(summary));
});

test('rejects a summary over the limit', () => {
  assert.throws(() => insertReleaseRow(INDEX, { ...ROW, summary: 'あ'.repeat(MAX_SUMMARY_CHARS + 1) }), /201 characters/);
});

test('rejects a second row for the same version', () => {
  const once = insertReleaseRow(INDEX, { ...ROW, summary: 'x' });
  assert.throws(() => insertReleaseRow(once, { ...ROW, summary: 'y' }), /already has a row/);
});

test('rejects a summary that would break the table cell', () => {
  assert.throws(() => insertReleaseRow(INDEX, { ...ROW, summary: 'a | b' }), /single table cell/);
  assert.throws(() => insertReleaseRow(INDEX, { ...ROW, summary: 'a\nb' }), /single table cell/);
});

test('rejects an index without a release row', () => {
  assert.throws(() => insertReleaseRow('# Releases\n', { ...ROW, summary: 'x' }), /no release row/);
});

const SERIES_INDEX = [
  '# Releases',
  '',
  '## バージョン番号について',
  '',
  'text',
  '',
  '## v2.0.0-rc (2026-12-)',
  '',
  '新しいものが上。',
  '',
  '| 版 | 日付 | 変更点 |',
  '|---|---|---|',
  '| [v2.0.0-rc.2](/crowi/release/2026/12/11/rc-2) | 2026-12-11 | rc2 |',
  '',
  '## v2.0.0-alpha (2026-06 - 2026-12)',
  '',
  '新しいものが上。',
  '',
  '| 版 | 日付 | 変更点 |',
  '|---|---|---|',
  '| [v2.0.0-alpha.32](/crowi/release/2026/11/01/alpha-32) | 2026-11-01 | a32 |',
  '',
].join('\n');

const rowsIn = (text, heading) => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`## ${heading}`));
  const end = lines.findIndex((l, i) => i > at && l.startsWith('## '));
  return lines.slice(at, end === -1 ? undefined : end).filter((l) => l.startsWith('| [v'));
};

test('--section puts the row at the top of that series table, matching the existing heading by prefix', () => {
  const out = insertReleaseRow(SERIES_INDEX, { version: 'v2.0.0-rc.3', page: '/crowi/release/2026/12/12/rc-3', date: '2026-12-12', summary: 'rc3', section: 'v2.0.0-rc' });
  assert.deepEqual(rowsIn(out, 'v2.0.0-rc').map((l) => l.split(']')[0]), ['| [v2.0.0-rc.3', '| [v2.0.0-rc.2']);
  assert.deepEqual(rowsIn(out, 'v2.0.0-alpha'), rowsIn(SERIES_INDEX, 'v2.0.0-alpha'));
});

test('--section creates a missing series above the first series, with its intro and table head', () => {
  const out = insertReleaseRow(SERIES_INDEX, { version: 'v2.0.1', page: '/crowi/release/2026/12/20/2-0-1', date: '2026-12-20', summary: 'fix', section: 'v2.0.x' });
  const lines = out.split('\n');
  const at = lines.indexOf('## v2.0.x');
  assert.ok(at > lines.indexOf('## バージョン番号について'));
  assert.equal(lines[at + 2], '新しいものが上。');
  assert.deepEqual(lines.slice(at + 4, at + 7), ['| 版 | 日付 | 変更点 |', '|---|---|---|', '| [v2.0.1](/crowi/release/2026/12/20/2-0-1) | 2026-12-20 | fix |']);
  assert.equal(lines[at + 8].startsWith('## v2.0.0-rc'), true);
  assert.equal(rowsIn(out, 'v2.0.0-rc').length, 1);
});

test('rows for two series inserted in turn stay in their own tables', () => {
  let out = insertReleaseRow(SERIES_INDEX, { version: 'v2.0.1', page: '/p/2-0-1', date: '2026-12-20', summary: 'a', section: 'v2.0.x' });
  out = insertReleaseRow(out, { version: 'v2.1.0-rc.0', page: '/p/2-1-0-rc-0', date: '2026-12-21', summary: 'b', section: 'v2.1.0-rc' });
  out = insertReleaseRow(out, { version: 'v2.0.2', page: '/p/2-0-2', date: '2026-12-22', summary: 'c', section: 'v2.0.x' });
  out = insertReleaseRow(out, { version: 'v2.1.0-rc.1', page: '/p/2-1-0-rc-1', date: '2026-12-23', summary: 'd', section: 'v2.1.0-rc' });
  assert.deepEqual(rowsIn(out, 'v2.0.x').map((l) => l.split(']')[0]), ['| [v2.0.2', '| [v2.0.1']);
  assert.deepEqual(rowsIn(out, 'v2.1.0-rc').map((l) => l.split(']')[0]), ['| [v2.1.0-rc.1', '| [v2.1.0-rc.0']);
  assert.equal(rowsIn(out, 'v2.0.0-rc').length, 1);
});

test('--section refuses an index with no series heading and keeps the other checks', () => {
  assert.throws(() => insertReleaseRow('# Releases\n', { ...ROW, summary: 'x', section: 'v2.0.x' }), /no release row/);
  assert.throws(() => insertReleaseRow(SERIES_INDEX, { version: 'v2.0.0-rc.2', page: '/p', date: '2026-12-12', summary: 'x', section: 'v2.0.0-rc' }), /already has a row/);
  assert.throws(() => insertReleaseRow(SERIES_INDEX, { ...ROW, summary: 'あ'.repeat(MAX_SUMMARY_CHARS + 1), section: 'v2.0.x' }), /limit is 200/);
});

test('sectionFor and slugFor follow the series table', () => {
  assert.deepEqual(['v2.0.1', 'v2.0.0', 'v2.1.0', 'v2.1.0-rc.0', 'v2.0.0-rc.3', 'v2.0.0-alpha.32'].map(sectionFor), ['v2.0.x', 'v2.0.x', 'v2.1.x', 'v2.1.0-rc', 'v2.0.0-rc', 'v2.0.0-alpha']);
  assert.deepEqual(['v2.0.1', 'v2.1.0-rc.0', 'v2.0.0-rc.3', 'v2.0.0-alpha.32', 'v2.1.0'].map(slugFor), ['2-0-1', '2-1-0-rc-0', 'rc-3', 'alpha-32', '2-1-0']);
  assert.throws(() => sectionFor('latest'), /not a release version/);
});
