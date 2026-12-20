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

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
    missed = uncollected(globs, files);
  } catch (globError) {
    process.stderr.write(`${manifestPath} testCollect has a glob that cannot be compiled (${globError.message})\n`);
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
