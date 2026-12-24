// @vitest-environment node
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { describe, expect, it } from 'vitest';
import { pageWriteErrorMessage } from './page-write-error';

const levelBody = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user', details: { requiredLevel: 'edit' } } };
const scopeBody = { error: { code: 'INSUFFICIENT_SCOPE', message: 'missing', details: { requiredScope: 'pages:write' } } };

describe('pageWriteErrorMessage', () => {
  it.each([
    [
      'en',
      'Restoring this page requires edit permission (edit).',
      'This action requires the pages:write token scope.',
      'The token lacks a scope this action requires.',
    ],
    [
      'ja',
      'このページの版の復元には編集権限（edit）が必要です。',
      'この操作にはトークンの pages:write スコープが必要です。',
      'この操作に必要なスコープがトークンにありません。',
    ],
  ] as const)('distinguishes level and scope refusals (%s)', (locale, level, scope, unknownScope) => {
    overwriteGetLocale(() => locale);
    expect(pageWriteErrorMessage(403, levelBody)).toBe(level);
    expect(pageWriteErrorMessage(403, scopeBody)).toBe(scope);
    expect(pageWriteErrorMessage(403, { error: { code: 'INSUFFICIENT_SCOPE', message: 'missing' } })).toBe(unknownScope);
  });

  it('uses the existing page-not-granted text for a details-less 403', () => {
    overwriteGetLocale(() => 'en');
    expect(pageWriteErrorMessage(403, { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' } })).toBe(
      'You do not have permission to access this page.',
    );
  });

  it('returns undefined for unknown, malformed and non-403 payloads', () => {
    expect(pageWriteErrorMessage(403, { error: { code: 'SOMETHING_NEW', message: 'x' } })).toBeUndefined();
    expect(
      pageWriteErrorMessage(403, { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user', details: { requiredLevel: 'manage' } } }),
    ).toBeUndefined();
    expect(pageWriteErrorMessage(403, undefined)).toBeUndefined();
    expect(pageWriteErrorMessage(404, levelBody)).toBeUndefined();
  });
});
