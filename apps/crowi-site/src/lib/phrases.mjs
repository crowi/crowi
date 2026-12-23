const words = new Intl.Segmenter('ja', { granularity: 'word' });

const JAPANESE = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;
const AFTER_PARTICLE = /[\p{sc=Hiragana}、。]$/u;
const HIRAGANA_START = /^\p{sc=Hiragana}/u;

/**
 * Splits Japanese text where a line may break without cutting a word or parting a word from its particle. A phrase
 * starts after hiragana or punctuation; hiragana itself starts one only after punctuation. Spaces that tie a Latin
 * word or a number to the Japanese after it become no-break spaces. Text without Japanese is returned whole.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitPhrases(text) {
  if (!JAPANESE.test(text)) return [text];
  const tied = text.replace(/(?<=[A-Za-z]) (?=\p{sc=Hiragana})|(?<=\d) (?=[\p{sc=Han}\p{sc=Katakana}])/gu, '\u00a0');
  const phrases = [''];
  for (const { segment, isWordLike } of words.segment(tied)) {
    const current = phrases[phrases.length - 1];
    const starts = isWordLike && AFTER_PARTICLE.test(current) && (!HIRAGANA_START.test(segment) || /[、。]$/u.test(current));
    if (starts) phrases.push(segment);
    else phrases[phrases.length - 1] += segment;
  }
  return phrases;
}
