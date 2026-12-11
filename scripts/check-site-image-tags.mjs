#!/usr/bin/env node
// Lists the references to the moving `rc` Docker tag that the site still gives
// to users (`crowi/crowi:rc`, `crowi/crowi-web:rc` and their `-slim` forms) in
// the quick-start compose file and the docs.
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
// Exit 0: no reference, 1: references listed as `<path>:<line>: <ref>`.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_DIRS = ['apps/crowi-site/public', 'apps/crowi-site/content/docs'];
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

/** `{ file, line, ref }` for every rc image reference under the site's public files and docs. */
export const findRcImageRefs = (root) => {
  const found = [];
  for (const rel of SCAN_DIRS) {
    const dir = path.join(root, rel);
    if (!existsSync(dir)) continue;
    for (const file of filesUnder(dir)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((text, i) => {
          for (const match of text.matchAll(RC_IMAGE_REF)) found.push({ file: path.relative(root, file), line: i + 1, ref: match[0] });
        });
    }
  }
  return found;
};

const main = () => {
  const at = process.argv.indexOf('--root');
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..') : process.argv[at + 1]);
  const refs = findRcImageRefs(root);
  if (refs.length === 0) {
    console.log('site image tags: no reference to the rc image tag remains.');
    return 0;
  }
  for (const r of refs) console.error(`${r.file}:${r.line}: ${r.ref}`);
  console.error(`site image tags: ${refs.length} reference(s) still point users at the rc image; replace them with latest once the stable images are out.`);
  return 1;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());
