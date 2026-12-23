import { describe, expect, it } from 'vitest';

import en from '../../messages/en.json';
import ja from '../../messages/ja.json';

const feedCopy = (messages: Record<string, string>) => Object.entries(messages).filter(([key]) => key.startsWith('feeds.'));
const jaCopy = feedCopy(ja);
const enCopy = feedCopy(en);

// API field / operator names. The English copy may use "after" / "before" / "match" as ordinary words.
const API_NAMES = ['prefix', 'glob', 'exact', 'within', 'after', 'before', 'author', 'lastUpdater', 'viewer', 'match', 'exclude', 'schemaVersion', 'sort'];
const API_ONLY_IN_ENGLISH = /\b(prefix|glob|exact|author|lastUpdater|viewer|match|exclude|schemaVersion|sort)\b/i;

describe('feeds.* copy', () => {
  it('has the same keys in ja and en', () => {
    expect(jaCopy.map(([key]) => key).sort()).toEqual(enCopy.map(([key]) => key).sort());
    expect(jaCopy.length).toBeGreaterThan(150);
  });

  it('includes the keys the screens fall back to', () => {
    for (const key of [
      'feeds.builder.loading',
      'feeds.builder.locked_blocked_banner',
      'feeds.builder.role_blocked_banner',
      'feeds.view.degraded',
      'feeds.view.degraded_role',
      'feeds.view.degraded_role_legacy',
      'feeds.view.degraded_generic',
      'feeds.view.locked_condition',
      'feeds.delete.error',
      'feeds.delete.forbidden',
    ]) {
      expect(ja).toHaveProperty([key]);
      expect(en).toHaveProperty([key]);
    }
  });

  it('says who sees a shared feed, what each reader gets and what can be inferred', () => {
    for (const phrase of ['その人が読めるページだけ', 'ロール名はそのロールを選べる人にだけ表示', '全利用者に公開', '推測']) {
      expect(ja['feeds.builder.disclosure']).toContain(phrase);
    }
    for (const phrase of ['only the pages they can read', 'only to readers who can select those roles', 'every active user', 'infer role membership']) {
      expect(en['feeds.builder.disclosure']).toContain(phrase);
    }
    expect(ja).not.toHaveProperty(['feeds.view.role_degraded']);
  });

  it('shows no API field or operator name', () => {
    for (const [key, value] of jaCopy) {
      for (const name of API_NAMES) expect(value.toLowerCase(), key).not.toContain(name.toLowerCase());
    }
    for (const [key, value] of enCopy) expect(value, key).not.toMatch(API_ONLY_IN_ENGLISH);
  });

  it('shows no server message in the Japanese copy', () => {
    // Every Japanese string is our own: an untranslated server sentence would have no Japanese character at all.
    for (const [key, value] of jaCopy) expect(value, key).toMatch(/[぀-ヿ一-鿿]/);
  });

  it('takes its limits from parameters instead of writing them in', () => {
    for (const [key, value] of [...jaCopy, ...enCopy]) expect(value, key).not.toMatch(/\b(16|20|32|50|100|500|512|3650)\b/);
  });
});
