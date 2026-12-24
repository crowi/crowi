#!/usr/bin/env node
// Lists the references to the moving `rc` Docker tag that the site and the
// README still give to users (`crowi/crowi:rc`, `crowi/crowi-web:rc` and their
// `-slim` forms) in the quick-start compose file, the docs and the README's pull
// commands.
//
// Before 2.0.0 an `rc` image is the right thing to point users at. After it,
// `latest` is 2.0.0 and `rc` means the next minor's release candidate, so those
// references must move to `latest`. That replacement can only happen once the
// 2.0.0 images exist (the site deploys on every push to main), so this check is
// not part of CI: the stable verify of the release skill runs it and does not
// call the release finished while it reports anything.
//
//   node scripts/check-site-image-tags.mjs [--root <repo root>]
//
// It also compares the versions in the self-hosting runner example with the
// workspace packages: new self-hosters copy that example, so it must move with
// every stable release, patches included.
//
// Exit 0: nothing to fix, 1: problems listed as `<path>[:<line>]: <what>`.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_DIRS = ['apps/crowi-site/public', 'apps/crowi-site/content/docs'];
const SCAN_FILES = ['README.md'];
const RC_IMAGE_REF = /\bcrowi\/crowi(?:-web)?:rc(?:-slim)?(?![\w.-])/g;

const filesUnder = (dir) => {
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else if (/\.(ya?ml|mdx?|json|txt|sh)$/.test(entry)) out.push(full);
  }
  return out;
};

/** `{ file, line, ref }` for every rc image reference under the site's public files, the docs and the README. */
export const findRcImageRefs = (root) => {
  const found = [];
  const files = [
    ...SCAN_DIRS.map((rel) => path.join(root, rel)).flatMap((dir) => (existsSync(dir) ? filesUnder(dir) : [])),
    ...SCAN_FILES.map((rel) => path.join(root, rel)).filter((file) => existsSync(file)),
  ];
  for (const file of files) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((text, i) => {
        for (const match of text.matchAll(RC_IMAGE_REF)) found.push({ file: path.relative(root, file), line: i + 1, ref: match[0] });
      });
  }
  return found;
};

const RUNNER_DOCS = ['ja', 'en'].map((lang) => `apps/crowi-site/content/docs/${lang}/operations/self-hosting.mdx`);

/** Versions of the public workspace packages, which are the released ones right after a stable release. */
const packageVersions = (root) => {
  const dir = path.join(root, 'packages');
  if (!existsSync(dir)) return new Map();
  return new Map(
    readdirSync(dir)
      .map((name) => path.join(dir, name, 'package.json'))
      .filter((file) => existsSync(file))
      .map((file) => JSON.parse(readFileSync(file, 'utf8')))
      .map((pkg) => [pkg.name, pkg.version]),
  );
};

const REQUIRED_DEPS = ['@crowi/api', '@crowi/plugin-storage-local', '@crowi/plugin-search-mongo', '@crowi/plugin-mail-smtp'];

/** Problems with the self-hosting runner example, as messages: a version that is not the released one, or a package Crowi cannot boot without. */
export const findRunnerExampleProblems = (root) => {
  const versions = packageVersions(root);
  const problems = [];
  for (const file of RUNNER_DOCS.filter((rel) => existsSync(path.join(root, rel)))) {
    const text = readFileSync(path.join(root, file), 'utf8');
    const block = text.match(/```json title="package\.json"\r?\n([\s\S]*?)```/);
    if (!block) {
      problems.push(`${file}: no package.json example found`);
      continue;
    }
    const deps = JSON.parse(block[1]).dependencies ?? {};
    for (const name of REQUIRED_DEPS) if (!deps[name]) problems.push(`${file}: ${name} is missing, Crowi does not boot without it`);
    for (const [name, pinned] of Object.entries(deps)) {
      const released = versions.get(name);
      if (pinned !== released) problems.push(`${file}: ${name} is ${pinned}, released is ${released ?? 'unknown'}`);
    }
    const released = versions.get('@crowi/api');
    const imageVersion = text.slice(block.index + block[0].length).match(/`(\d+\.\d+\.\d+)`/)?.[1];
    if (imageVersion !== released) problems.push(`${file}: the note below the example names image ${imageVersion ?? 'none'}, released is ${released ?? 'unknown'}`);
  }
  return problems;
};

const main = () => {
  const at = process.argv.indexOf('--root');
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..') : process.argv[at + 1]);
  const runnerProblems = findRunnerExampleProblems(root);
  for (const problem of runnerProblems) console.error(problem);
  const refs = findRcImageRefs(root);
  if (refs.length === 0) {
    console.log('site image tags: no reference to the rc image tag remains.');
    return runnerProblems.length === 0 ? 0 : 1;
  }
  for (const r of refs) console.error(`${r.file}:${r.line}: ${r.ref}`);
  console.error(`site image tags: ${refs.length} reference(s) still point users at the rc image; replace them with latest once the stable images are out.`);
  return 1;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());
