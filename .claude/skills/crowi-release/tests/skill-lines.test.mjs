import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SKILL = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');

test('SKILL.md keeps the operating points of the release lines', () => {
  const required = [
    'release-line.sh of-version',
    'RC_LINE',
    'changeset pre enter rc',
    'changeset pre exit',
    'release-line-merge.mjs',
    'release-rehearsal.mjs',
    'check-site-image-tags.mjs',
    '--previous-of',
    '--print-section',
    '--print-slug',
    'stable は main からだけ',
    '失敗したときの戻し方',
    'changeset-release/<ブランチ>',
    'git ls-remote --tags origin',
    'release-manifest.mjs',
  ];
  for (const text of required) assert.ok(SKILL.includes(text), `SKILL.md lost: ${text}`);
});

test('SKILL.md has a section for each procedure', () => {
  for (const heading of ['## 予行', '## 2.0.0 を出す', '## RC の線を有効にする', '## 線に main を取り込む', '## 次の minor を出す', '## 失敗したときの戻し方']) {
    assert.ok(SKILL.split('\n').some((l) => l.startsWith(heading)), `no section: ${heading}`);
  }
});

test('the failure table keeps its rows', () => {
  for (const row of ['gate か manifest が落ちた', 'npm の publish が途中で落ちた', 'dist-tag が想定と違う', 'Docker の移動 tag が誤った image を指した']) {
    assert.ok(SKILL.includes(row), `no failure row: ${row}`);
  }
});
