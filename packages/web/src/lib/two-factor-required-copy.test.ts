import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';

// The wording agreed for requiring two-step verification. The screens' own tests find text through these keys.
const COPY = [
  [
    'admin.auth.two_factor_switch',
    'パスワードでサインインする人に 2 段階認証を必須にする',
    'Require two-step verification for everyone who signs in with a password',
  ],
  [
    'admin.auth.two_factor_switch_description',
    '有効にすると、2 段階認証が未設定の人は、設定するまでほかの操作ができません。外部サービスやパスキーでのサインインと、アクセストークンには影響しません。',
    "When on, people who haven't set up two-step verification can do nothing else until they do. Sign-ins with an external service or a passkey, and access tokens, aren't affected.",
  ],
  ['admin.auth.two_factor_conditions_heading', '有効にする条件', 'Before you can turn this on'],
  ['admin.auth.two_factor_condition_met', '満たしています', 'Met'],
  ['admin.auth.two_factor_condition_unmet', '未達成', 'Not met'],
  ['admin.auth.two_factor_condition_encryption', '暗号化キー（CROWI_ENCRYPTION_KEY）が設定されている', 'The encryption key (CROWI_ENCRYPTION_KEY) is set'],
  ['admin.auth.two_factor_condition_own', 'あなたの 2 段階認証が有効になっている', 'Two-step verification is on for your account'],
  ['admin.auth.two_factor_condition_backup', 'あなたの予備のコードの保存が確認されている', 'You have confirmed that your backup codes are saved'],
  ['admin.auth.two_factor_condition_recent', '5 分以内にサインインしている', 'You signed in within the last 5 minutes'],
  ['admin.auth.two_factor_sign_in_again', 'サインインし直す', 'Sign in again'],
  [
    'admin.auth.two_factor_sign_in_again_lead',
    'この設定を有効にするには、{email} でサインインし直してください。',
    'To turn this setting on, sign in again as {email}.',
  ],
  [
    'admin.auth.two_factor_users_to_be_asked',
    'パスワードがあり、2 段階認証が未設定の有効なアカウント: {count} 人。外部サービスやパスキーでサインインする人は、設定を求められません。',
    "Active accounts with a password and no two-step verification: {count}. People who sign in with an external service or a passkey aren't asked.",
  ],
  [
    'admin.auth.two_factor_way_back',
    '管理者が 1 人でも有効にできます。認証アプリと予備のコードの両方を失ったときは、別の管理者がいれば管理画面のユーザー一覧の「2 段階認証を解除」で外せます。いなければサーバーで crowi-admin mfa disable を実行します。設定の画面で登録できない人がいるときは、このスイッチをオフにできます。管理画面を操作できないときは、crowi-admin mfa require-off で必須を解除して api を再起動します。',
    'One administrator is enough to turn this on. If you lose both your authenticator app and your backup codes, another administrator can use "Remove two-step verification" in the admin user list. If there is no other administrator, run crowi-admin mfa disable on the server. If someone can\'t complete setup, you can turn this switch off. If you can\'t use the admin settings, run crowi-admin mfa require-off and restart the api.',
  ],
  [
    'errors.two_factor_requirement_not_met',
    '条件を満たしていないため、有効にできませんでした。一覧を確認してください。',
    "It couldn't be turned on because a condition isn't met. Check the list.",
  ],
  [
    'two_factor.required_lead',
    'この Wiki では、パスワードでサインインする人に 2 段階認証が必須です。設定すると、続きを利用できます。',
    'This wiki requires two-step verification for everyone who signs in with a password. Set it up to continue.',
  ],
  ['two_factor.required_signed_in_as', '{name}（{email}）としてサインインしています。', 'Signed in as {name} ({email}).'],
  [
    'two_factor.required_passkey_hint',
    'パスキーを登録している場合は、ログアウトしてパスキーでサインインすることもできます。',
    'If you have a passkey, you can also log out and sign in with it.',
  ],
  [
    'two_factor.required_no_password',
    'このアカウントにはパスワードがありません。ログアウトして、外部サービスでサインインし直してください。',
    'This account has no password. Log out, then sign in with an external service.',
  ],
  [
    'edit.two_factor_required_description',
    '2 段階認証の設定が必要になりました。編集中の内容は保持されます。設定すると、そのまま編集を続けられます。',
    'Two-step verification is now required. Your edits are kept. Set it up to continue editing.',
  ],
  [
    'me.two_factor.required_note',
    '管理者が 2 段階認証を必須にしているため、無効にできません。認証アプリは設定し直せます。',
    "Your administrator requires two-step verification, so you can't turn it off. You can set up your authenticator app again.",
  ],
  ['me.two_factor.reset_app', '認証アプリを設定し直す', 'Set up your authenticator app again'],
  [
    'me.two_factor.reset_app_body',
    '今の認証アプリと予備のコードは使えなくなります。サインインし直して、すぐに新しく設定してください。',
    'Your current authenticator app and backup codes will stop working. Sign in again and set up a new one right away.',
  ],
  ['me.two_factor.reset_app_confirm', '解除してサインインし直す', 'Remove and sign in again'],
  [
    'auth.login.two_factor_reset_notice',
    '認証アプリの登録を解除しました。サインインして、新しく設定してください。',
    'Your authenticator app was removed. Sign in and set up a new one.',
  ],
  [
    'errors.two_factor_required',
    '2 段階認証は必須のため、無効にできません。画面を読み直してください。',
    "Two-step verification is required, so it can't be turned off. Reload the page.",
  ],
  ['errors.two_factor_setup_required', '続けるには、2 段階認証の設定が必要です。', 'Set up two-step verification to continue.'],
] as const;

describe('required two-step verification copy', () => {
  it.each(COPY)('%s', (key, ja, en) => {
    // Placeholders are filled with their own name, so that they read as written.
    const params = { email: '{email}', name: '{name}', count: '{count}' };
    const message = m[key] as (input: typeof params, options: { locale: 'ja' | 'en' }) => string;
    expect(message(params, { locale: 'ja' })).toBe(ja);
    expect(message(params, { locale: 'en' })).toBe(en);
  });
});
