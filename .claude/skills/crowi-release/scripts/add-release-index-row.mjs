#!/usr/bin/env node
// Inserts one release row into the team wiki's /crowi/release/ index body.
//
//   node add-release-index-row.mjs --in <index.md> --out <new.md> \
//     --version v2.0.0-alpha.N --page /crowi/release/YYYY/MM/DD/alpha-N \
//     --date YYYY-MM-DD --summary "<変更点>" [--section v2.0.x]
//   node add-release-index-row.mjs --print-section v2.0.1   # -> v2.0.x
//   node add-release-index-row.mjs --print-slug v2.1.0-rc.0 # -> 2-1-0-rc-0
//
// The index keeps one table per series under a `## v...` heading; a row goes to
// the table of its own series (`--section`, see sectionFor), which is created
// above the first series when it does not exist yet. Without `--section` the
// row goes above the first row of the index, as it always did.
//
// Exits 1 without writing when the summary exceeds MAX_SUMMARY_CHARS, when the
// version already has a row, or when the index has no release table. The cap
// is enforced here rather than left to the writer because a written limit was
// broken release after release: the summary kept absorbing procedures and
// notes from the detail page.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

export const MAX_SUMMARY_CHARS = 200;

const ROW_PREFIX = '| [v';

const SECTION_INTRO = '新しいものが上。';
const TABLE_HEAD = ['| 版 | 日付 | 変更点 |', '|---|---|---|'];

const splitVersion = (version) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+)\.(\d+))?$/.exec(version);
  if (!m) throw new Error(`not a release version: ${version}`);
  return { major: m[1], minor: m[2], patch: m[3], channel: m[4] ?? null, n: m[5] ?? null };
};

// W-1: a stable version belongs to its minor's series (`v2.0.x`), a prerelease
// to the series of its core and channel (`v2.1.0-rc`).
export function sectionFor(version) {
  const v = splitVersion(version);
  return v.channel === null ? `v${v.major}.${v.minor}.x` : `v${v.major}.${v.minor}.${v.patch}-${v.channel}`;
}

// W-3: the detail page slug. The prereleases of 2.0.0 keep `<channel>-<N>`
// (existing pages such as `rc-3`); everything else is the version with dots as
// dashes (`2-0-1`, `2-1-0-rc-0`).
export function slugFor(version) {
  const v = splitVersion(version);
  if (v.channel !== null && v.major === '2' && v.minor === '0' && v.patch === '0') return `${v.channel}-${v.n}`;
  return version.replace(/^v/, '').replace(/\./g, '-');
}

const isHeading = (line) => /^## /.test(line);

function insertIntoSection(lines, section, row) {
  const at = lines.findIndex((line) => line === `## ${section}` || line.startsWith(`## ${section} `));
  if (at === -1) {
    const first = lines.findIndex((line) => /^## v/.test(line));
    if (first === -1) throw new Error('no release row found to insert above');
    lines.splice(first, 0, `## ${section}`, '', SECTION_INTRO, '', ...TABLE_HEAD, row, '');
    return;
  }
  let end = lines.findIndex((line, i) => i > at && isHeading(line));
  if (end === -1) end = lines.length;
  const separator = lines.findIndex((line, i) => i > at && i < end && /^\|[\s:|-]+\|$/.test(line));
  if (separator === -1) throw new Error(`the section "${section}" has no table`);
  lines.splice(separator + 1, 0, row);
}

export function insertReleaseRow(index, { version, page, date, summary, section }) {
  const text = summary.trim();
  if (text.includes('\n') || text.includes('|')) {
    throw new Error('summary must be a single table cell: no newline and no "|"');
  }
  const length = [...text].length;
  if (length > MAX_SUMMARY_CHARS) {
    throw new Error(`summary is ${length} characters; the limit is ${MAX_SUMMARY_CHARS}. Move procedures, reasons and asides to the detail page.`);
  }
  const lines = index.split('\n');
  if (lines.some((line) => line.startsWith(`| [${version}](`))) {
    throw new Error(`the index already has a row for ${version}`);
  }
  const row = `| [${version}](${page}) | ${date} | ${text} |`;
  if (section) {
    insertIntoSection(lines, section, row);
    return lines.join('\n');
  }
  const first = lines.findIndex((line) => line.startsWith(ROW_PREFIX));
  if (first === -1) {
    throw new Error('no release row found to insert above');
  }
  lines.splice(first, 0, row);
  return lines.join('\n');
}

function main() {
  const { values } = parseArgs({
    options: {
      in: { type: 'string' },
      out: { type: 'string' },
      version: { type: 'string' },
      page: { type: 'string' },
      date: { type: 'string' },
      summary: { type: 'string' },
      section: { type: 'string' },
      'print-section': { type: 'string' },
      'print-slug': { type: 'string' },
    },
  });
  if (values['print-section'] || values['print-slug']) {
    try {
      console.log(values['print-section'] ? sectionFor(values['print-section']) : slugFor(values['print-slug']));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    return;
  }
  const missing = ['in', 'out', 'version', 'page', 'date', 'summary'].filter((k) => !values[k]);
  if (missing.length > 0) {
    console.error(`missing options: ${missing.map((k) => `--${k}`).join(' ')}`);
    process.exit(1);
  }
  try {
    const next = insertReleaseRow(readFileSync(values.in, 'utf8'), values);
    writeFileSync(values.out, next);
    console.log(`inserted ${values.version} (${[...values.summary.trim()].length}/${MAX_SUMMARY_CHARS} characters)`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
