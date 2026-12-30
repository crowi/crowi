/** Looks for the values of a fake source in a text, in the spellings a leak could take. */
import { createHash } from 'node:crypto';

export const spellings = (marker: string): string[] => [
  marker,
  encodeURIComponent(marker),
  Buffer.from(marker, 'utf8').toString('base64').replace(/=+$/, ''),
  marker.toLowerCase(),
  createHash('sha256').update(marker).digest('hex'),
];

export const leaked = (text: string, markers: readonly string[]): string[] =>
  markers.flatMap((marker) => spellings(marker).filter((spelling) => text.includes(spelling)));
