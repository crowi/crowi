#!/usr/bin/env node
// test-collect — which of the given test files no test runner in this repo
// would collect, according to `testCollect` in .claude/dev-cycle.json (an
// array of repo-relative globs, one per runner include pattern or explicitly
// listed file).
//
//   node test-collect.mjs <manifest> <test-file>...
//
// stdout: one uncollected file per line. Exit 0: every file is collected.
// Exit 1: some are not (listed). Exit 3: the manifest file does not exist
// (nothing to check against). Exit 2: the manifest is unreadable or its
// testCollect is missing or malformed (reason on stderr).
//
// Glob syntax: `**` crosses directories (`**/` also matches zero directories),
// `*` and `?` stay inside one path segment, `{a,b}` alternates, `[...]` is a
// character class.
//
// An entry `script:<dir>/package.json#<script>` stands for the test files that
// script names one by one (`tsx --test a.test.ts b.test.ts`, `for f in a.test.sh
// ...`), read from that package.json at check time, so a runner that lists its
// files is never copied into the manifest and cannot drift from it.

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ENTRY = /^script:(.+)#([^#]+)$/;
const LISTED_TEST_FILE = /^[\w./@-]+\.(test|spec)\.[a-z]+$/;

// expandScriptEntries(entries, repoRoot): the entries with every `script:`
// entry replaced by the files its script lists (repo-relative). Throws when
// the package.json or the script is missing.
export function expandScriptEntries(entries, repoRoot) {
  return entries.flatMap((entry) => {
    const m = SCRIPT_ENTRY.exec(entry);
    if (!m) return [entry];
    const [, manifest, name] = m;
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, manifest), 'utf8'));
    const script = pkg.scripts?.[name];
    if (typeof script !== 'string') throw new Error(`${manifest} has no script ${name}`);
    const dir = path.posix.dirname(manifest);
    return script
      .split(/[\s;]+/)
      .filter((token) => LISTED_TEST_FILE.test(token))
      .map((token) => path.posix.normalize(dir === '.' ? token : `${dir}/${token}`));
  });
}

export function globToRegExp(glob) {
  let out = '';
  let braces = 0;
  const g = glob.replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      braces++;
      out += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      out += ')';
    } else if (c === ',' && braces > 0) {
      out += '|';
    } else if (c === '[') {
      const end = g.indexOf(']', i + 2);
      if (end === -1) {
        out += '\\[';
      } else {
        const raw = g.slice(i + 1, end).replace(/\\/g, '\\\\');
        // A negated class still stays inside one path segment.
        out += raw.startsWith('!') ? `[^/${raw.slice(1)}]` : `[${raw}]`;
        i = end;
      }
    } else {
      out += c.replace(/[.+^$()|\\\]]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

export function uncollected(globs, files) {
  const patterns = globs.map(globToRegExp);
  return files.filter((file) => !patterns.some((re) => re.test(file.replace(/^\.\//, ''))));
}

export function readTestCollect(manifestText) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    return { error: `is not valid JSON (${error.message})` };
  }
  const value = manifest?.testCollect;
  if (!Array.isArray(value) || value.length === 0 || value.some((g) => typeof g !== 'string' || !g.trim())) {
    return { error: 'testCollect must be a non-empty array of glob strings' };
  }
  return { globs: value };
}

function main(argv) {
  const [manifestPath, ...files] = argv;
  if (!manifestPath) {
    process.stderr.write('usage: test-collect.mjs <manifest> <test-file>...\n');
    process.exit(2);
  }
  let text;
  try {
    text = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') process.exit(3);
    process.stderr.write(`cannot read ${manifestPath}: ${error.message}\n`);
    process.exit(2);
  }
  const { globs, error } = readTestCollect(text);
  if (error) {
    process.stderr.write(`${manifestPath} ${error}\n`);
    process.exit(2);
  }
  let missed;
  try {
    // The manifest lives at <repo>/.claude/dev-cycle.json.
    const repoRoot = path.dirname(path.dirname(path.resolve(manifestPath)));
    missed = uncollected(expandScriptEntries(globs, repoRoot), files);
  } catch (globError) {
    process.stderr.write(`${manifestPath} testCollect cannot be used (${globError.message})\n`);
    process.exit(2);
  }
  if (missed.length) process.stdout.write(`${missed.join('\n')}\n`);
  process.exit(missed.length ? 1 : 0);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) main(process.argv.slice(2));
