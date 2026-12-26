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

  it('has the sentences of the builder and not the retired ones', () => {
    for (const key of [
      'back_to_feed',
      'ai_example',
      'remove_condition_named',
      'time_period_updated',
      'depth_from',
      'updated_load',
      'conditions_not_saveable',
    ]) {
      expect(ja).toHaveProperty([`feeds.builder.${key}`]);
    }
    const retired = [
      'unsaved_note',
      'basic',
      'preview',
      'preview_invalid',
      'exclude_toggle',
      'add_common',
      'add_more',
      'people_or',
      'time_start',
      'time_start_none',
      'time_end',
      'remove_condition',
      'visibility_private_help',
      'visibility_restricted_help',
      'visibility_workspace_help',
      'disclosure_restricted',
    ];
    for (const key of retired) {
      expect(ja).not.toHaveProperty([`feeds.builder.${key}`]);
      expect(en).not.toHaveProperty([`feeds.builder.${key}`]);
    }
    // The read-only panel of the view screen still uses these.
    for (const key of ['time_start_within', 'time_start_after', 'time_before', 'depth_min', 'depth_max', 'viewer', 'match_heading', 'exclude_heading']) {
      expect(ja).toHaveProperty([`feeds.builder.${key}`]);
    }
  });

  it('has the sentences for a feed changed elsewhere and for the preview count', () => {
    const keys = ['applied', 'conflict_title', 'conflict_body', 'keep_editing', 'load', 'overwrite'].map((key) => `feeds.sync.${key}`);
    for (const key of [...keys, 'feeds.builder.preview_more_count', 'feeds.builder.preview_more_count_at_least']) {
      expect(ja).toHaveProperty([key]);
      expect(en).toHaveProperty([key]);
    }
  });

  it('says who sees the text of a shared feed and what each reader gets', () => {
    for (const phrase of ['開ける人には', '読めるものだけ']) expect(ja['feeds.builder.disclosure']).toContain(phrase);
    for (const phrase of ['who can open the feed', 'only the pages they can read']) expect(en['feeds.builder.disclosure']).toContain(phrase);
    expect(ja).not.toHaveProperty(['feeds.view.role_degraded']);
  });

  it('says that a restricted feed is seen by those who can open it, not by everyone', () => {
    for (const key of ['feeds.view.conditions_visible_restricted', 'feeds.builder.disclosure'] as const) {
      expect(ja[key]).toContain('開ける人');
      expect(ja[key]).not.toMatch(/すべてのメンバー|全員/);
      expect(en[key]).toContain('who can open');
      expect(en[key]).not.toMatch(/every member|everyone(?! who)/);
    }
  });

  it('keeps what concerns roles apart: who sees role names and what can be inferred', () => {
    for (const phrase of ['ロール名はそのロールを選べる人にだけ表示', '推測']) expect(ja['feeds.builder.disclosure_roles']).toContain(phrase);
    for (const phrase of ['only to readers who can select those roles', 'infer role membership']) {
      expect(en['feeds.builder.disclosure_roles']).toContain(phrase);
    }
    expect(ja['feeds.builder.disclosure']).not.toContain('ロール');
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
