import { Fragment } from 'react';
import { splitPhrases } from '@/lib/phrases.mjs';

/**
 * Short display text that wraps only between phrases. `word-break: auto-phrase` does this in Chromium alone, and
 * elsewhere `text-wrap: balance` cuts Japanese words in half, so the break points are written into the page.
 * An array is one entry per line.
 */
export function Phrases({ text }: { text: string | string[] }) {
  return (
    <span className="[overflow-wrap:anywhere] [word-break:keep-all]">
      {[text].flat().map((line, lineIndex) => (
        <Fragment key={line}>
          {lineIndex > 0 && <br />}
          {splitPhrases(line).map((phrase, index) => (
            <Fragment key={index}>
              {index > 0 && <wbr />}
              {phrase}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </span>
  );
}
