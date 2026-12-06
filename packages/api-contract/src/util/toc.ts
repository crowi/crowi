import { stripKnownHtmlTags } from './html-elements';

/** A heading string as shown to people: inline HTML removed, whitespace (setext line breaks included) collapsed to one line. */
export function tocLabel(text: string): string {
  return stripKnownHtmlTags(text).replace(/\s+/g, ' ').trim();
}

/** One toc line: `<anchorId>\t<#...> <label>` — `cut -f1` yields the anchorId, the `#` count the depth. */
export function formatTocLine(entry: { level: number; text: string; anchorId: string }): string {
  return `${entry.anchorId}\t${'#'.repeat(entry.level)} ${tocLabel(entry.text)}`;
}
