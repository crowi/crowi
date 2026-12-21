#!/usr/bin/env node
// Counts a post the way X does (twitter-text v3 weighting): every URL is 23,
// code points in U+0000-U+10FF and a few punctuation ranges are 1, everything
// else (Japanese, emoji) is 2. Exits 1 when a file is over the 280 limit.
//
//   node count-x-chars.mjs <file> [<file> ...]

import { readFileSync } from 'node:fs';

const LIMIT = 280;
const LIGHT = [
  [0x0000, 0x10ff],
  [0x2000, 0x200d],
  [0x2010, 0x201f],
  [0x2032, 0x2037],
];

export const xWeight = (text) => {
  let n = 0;
  const rest = text.replace(/https?:\/\/\S+/g, () => {
    n += 23;
    return '';
  });
  for (const ch of rest) {
    const c = ch.codePointAt(0);
    n += LIGHT.some(([lo, hi]) => c >= lo && c <= hi) ? 1 : 2;
  }
  return n;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  let over = false;
  for (const file of process.argv.slice(2)) {
    const n = xWeight(readFileSync(file, 'utf8').replace(/\n+$/, ''));
    console.log(`${file}: ${n}/${LIMIT}${n > LIMIT ? ' OVER' : ''}`);
    if (n > LIMIT) over = true;
  }
  process.exit(over ? 1 : 0);
}
