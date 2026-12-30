import { EXTERNAL_SCOPE_CHOICES, ISSUABLE_SCOPES, isExplicitPermissionScope } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';

import { summarizeOAuthScopes } from './oauth-scope-summary';

describe('summarizeOAuthScopes', () => {
  it.each([
    [['write', 'read', 'pages:read', 'pages:write'], ['Wiki 全体の読み書き']],
    [['read', 'pages:read'], ['Wiki 全体の読み取り']],
    [['pages:write', 'pages:read'], ['ページの読み書き']],
    [['pages:read'], ['ページの読み取り']],
    // `pages:write` also satisfies a `pages:read` check.
    [['pages:write'], ['ページの読み書き']],
    [
      ['pages:read', 'pages:write', 'roles:read'],
      ['ページの読み書き', 'Role の閲覧'],
    ],
    [
      ['pages:read', 'comments:write', 'future:scope'],
      ['ページの読み取り', 'comments:write', 'future:scope'],
    ],
    [
      ['read', 'pages:write'],
      ['Wiki 全体の読み取り', 'ページの読み書き'],
    ],
    [
      ['pages:read', 'page-access:propose'],
      ['ページの読み取り', '権限の変更の提案'],
    ],
    [['roles:propose'], ['権限の変更の提案']],
    [
      ['pages:read', 'feeds:read'],
      ['ページの読み取り', 'フィードの読み取り'],
    ],
    [['feeds:write'], ['フィードの読み書き']],
    [
      ['read', 'feeds:read', 'feeds:write'],
      ['Wiki 全体の読み取り', 'フィードの読み書き'],
    ],
  ])('summarizes %j', (scopes, expected) => {
    expect(summarizeOAuthScopes(scopes)).toEqual(expected);
  });

  it('summarizes the first-party apps by their current scopes', () => {
    // crowi-cli: every issuable scope; crowi-ios: the same without the explicit permission scopes; crowi-mcp: pages, files and feeds.
    expect(summarizeOAuthScopes(ISSUABLE_SCOPES)).toEqual(['Wiki 全体の読み書き', '権限の変更の提案', 'Role の閲覧']);
    expect(summarizeOAuthScopes(ISSUABLE_SCOPES.filter((scope) => !isExplicitPermissionScope(scope)))).toEqual(['Wiki 全体の読み書き']);
    expect(summarizeOAuthScopes(EXTERNAL_SCOPE_CHOICES.read_write)).toEqual(['ページの読み書き', 'ファイルの追加', 'フィードの読み書き']);
  });

  it('shows scope names when no phrase applies', () => {
    expect(summarizeOAuthScopes(['comments:read', 'custom'])).toEqual(['comments:read', 'custom']);
    expect(summarizeOAuthScopes([])).toEqual([]);
  });
});
