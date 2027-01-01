export interface TextSegment {
  text: string;
  isUrl: boolean;
}

const URL_START = /(?<![A-Za-z0-9])https?:\/\/(?=[A-Za-z0-9[])/gi;
const URL_CHAR = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
const TRAILING_PUNCTUATION = /[.,:;!?'*_~]/;

/**
 * Split plain text into `http(s)` URLs and the text around them. Joining the segments gives the input back.
 *
 * A URL is ASCII only: Japanese is often written right after one with no space, and a URL copied from the address bar has its non-ASCII characters percent-encoded.
 * It also ends before a closing bracket it did not open, and leaves out punctuation at its end.
 *
 * The iOS app splits comments the same way; keep the cases in `split-urls.test.ts` in step with it.
 */
export function splitUrls(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let done = 0;
  let scanned = 0;
  for (const match of text.matchAll(URL_START)) {
    if (match.index < scanned) continue;
    const end = findUrlEnd(text, match.index + match[0].length);
    scanned = end;
    const url = text.slice(match.index, end);
    if (!URL.canParse(url)) continue;
    if (match.index > done) segments.push({ text: text.slice(done, match.index), isUrl: false });
    segments.push({ text: url, isUrl: true });
    done = end;
  }
  if (done < text.length) segments.push({ text: text.slice(done), isUrl: false });
  return segments;
}

function findUrlEnd(text: string, hostStart: number): number {
  let end = hostStart;
  let parens = 0;
  let brackets = 0;
  for (; end < text.length && URL_CHAR.test(text[end]); end++) {
    const char = text[end];
    if (char === '(') parens++;
    else if (char === '[') brackets++;
    else if (char === ')' && --parens < 0) break;
    else if (char === ']' && --brackets < 0) break;
  }
  while (end > hostStart && TRAILING_PUNCTUATION.test(text[end - 1])) end--;
  return end;
}
