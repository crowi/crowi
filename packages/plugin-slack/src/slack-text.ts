/** Text from wiki users is data: without raw `<` `>` it cannot form a mention (`<!channel>`) or a link. */
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** For the URL half of `<url|label>`, where `|`, `>` and whitespace would end or split the token. */
export function escapeSlackLinkUrl(url: string): string {
  return url.replace(/[|<>\s]/g, (char) => encodeURIComponent(char));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function truncateGraphemes(text: string, max: number): string {
  let count = 0;
  for (const { index } of graphemes.segment(text)) {
    count += 1;
    if (count > max) return `${text.slice(0, index).trimEnd()}…`;
  }
  return text;
}
