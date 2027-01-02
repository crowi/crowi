import type { MailCatalog } from './index';

const twoFactorRemoved = {
  subject: '{{ appTitle }} の 2 段階認証が解除されました',
  preheader: '2 段階認証が解除されました',
  heading: '2 段階認証が解除されました',
  intro:
    '管理者が、あなたのアカウントの認証アプリ・予備のコード・パスキーの登録をすべて解除しました。すべての端末でサインアウトされ、個人アクセストークンと認証済みアプリも使えなくなりました。送信済みのパスワード再設定のリンクは使えません。この操作でパスワードは変わりません。サインインできないときは、サインイン画面からパスワードを再設定してください。サインインしたら、設定画面で 2 段階認証を登録し直してください。',
  ignoreNote: '依頼した覚えがない場合は、ただちにパスワードを再設定し、管理者に連絡してください。',
};

const passkeyNote =
  '登録していたパスキーは使えなくなりました。サインイン画面の候補に出ても選ばず、パスワードか外部アカウントでサインインしてください。端末に残ったパスキーは削除できます。';

export const ja: MailCatalog = {
  invite: {
    subject: '{{ appTitle }} への招待',
    preheader: '招待を受けてアカウントをセットアップしてください。',
    heading: '招待が届いています',
    intro: 'Wiki に招待されました。下のボタンからユーザー名とパスワードを設定して、アカウントを有効化してください。',
    cta: '招待を受ける',
    expiresNote: 'この招待リンクは 7 日間有効です。',
    ignoreNote: 'この招待に心当たりがない場合は、このメールを無視してください。',
  },
  activation: {
    subject: '{{ appTitle }} のメールアドレス確認',
    preheader: 'メールアドレスを確認してアカウントを有効化してください。',
    heading: 'メールアドレスの確認',
    intro: 'ご登録ありがとうございます。下のボタンからメールアドレスを確認して、アカウントを有効化してください。',
    cta: 'メールアドレスを確認',
    expiresNote: 'この確認リンクは 24 時間有効です。',
    ignoreNote: 'このアカウントに心当たりがない場合は、このメールを無視してください。',
  },
  passwordReset: {
    subject: '{{ appTitle }} のパスワード再設定',
    preheader: 'パスワードを再設定してください。',
    heading: 'パスワードの再設定',
    intro: 'パスワード再設定のリクエストを受け付けました。下のボタンから新しいパスワードを設定してください。',
    cta: 'パスワードを再設定',
    expiresNote: 'このパスワード再設定リンクは 1 時間有効です。',
    ignoreNote: 'パスワード再設定をリクエストしていない場合は、このメールを無視してください。パスワードは変更されません。',
  },
  adminPasswordReset: {
    subject: '{{ appTitle }} のパスワード再設定 (管理者から)',
    preheader: '管理者がパスワードの再設定を手配しました。',
    heading: 'パスワードの再設定',
    intro:
      '管理者が、あなたのアカウントのパスワードの再設定を手配しました。下のボタンから新しいパスワードを設定してください。これまでのパスワードは使えなくなり、すべての端末でサインアウトされています。',
    cta: 'パスワードを再設定',
    expiresNote: 'このリンクは 1 時間有効で、1 回だけ使えます。期限が切れたら、ログイン画面の「パスワードをお忘れですか?」から再設定できます。',
    ignoreNote: '心当たりがない場合は、管理者に問い合わせてください。',
  },
  test: {
    subject: '{{ appTitle }}: テストメール',
    preheader: 'メール設定は正常に動作しています。',
    heading: 'メール設定は正常に動作しています',
    intro: 'これは管理画面のメール設定から送信されたテストメールです。これが届いていれば、メール送信は正しく設定されています。',
  },
  passwordChanged: {
    subject: '{{ appTitle }} のパスワードが変更されました',
    preheader: 'パスワードが変更されました。',
    heading: 'パスワードが変更されました',
    intro: 'あなたのアカウントのパスワードが変更されたことをお知らせします。',
    ignoreNote: 'この変更に心当たりがない場合は、ただちにパスワードを再設定し、管理者に連絡してください。',
  },
  passkeyAdded: {
    subject: '{{ appTitle }} のアカウントにパスキーが追加されました',
    preheader: 'パスキーが追加されました。',
    heading: 'パスキーが追加されました',
    intro: 'お使いのアカウントに、サインインに使える新しいパスキーが追加されました。',
    ignoreNote: '心当たりがない場合は、管理者に連絡してください。',
  },
  passkeyRemoved: {
    subject: '{{ appTitle }} のアカウントからパスキーが削除されました',
    preheader: 'パスキーが削除されました。',
    heading: 'パスキーが削除されました',
    intro: 'お使いのアカウントのパスキーは、サインインに使えなくなりました。',
    ignoreNote: '心当たりがない場合は、管理者に連絡してください。',
  },
  twoFactorRemoved,
  twoFactorRemovedWithPasskeys: { ...twoFactorRemoved, intro: `${twoFactorRemoved.intro}${passkeyNote}` },
  adminApprovalPending: {
    subject: '{{ appTitle }} に承認待ちのユーザーがいます',
    preheader: '自己登録したユーザーの承認が必要です。',
    heading: '承認待ちのユーザーがいます',
    intro: '新しいユーザーが登録し、管理者による承認を待っています:',
    cta: 'ユーザーを確認',
  },
  emailChange: {
    subject: '{{ appTitle }} の新しいメールアドレスの確認',
    preheader: '新しいメールアドレスを確認してください。',
    heading: '新しいメールアドレスの確認',
    intro: 'あなたのアカウントのメールアドレスをこのアドレスに変更するリクエストがありました。下のボタンをクリックして変更を確定してください。',
    cta: '新しいメールアドレスを確認',
    expiresNote: 'この確認リンクは 24 時間有効です。',
    ignoreNote: 'この変更に心当たりがない場合は、このメールを無視してください。メールアドレスは変更されません。',
  },
  common: {
    footerTagline: 'Empower the team with sharing your knowledge.',
    linkFallback: '上のボタンが動作しない場合は、次の URL をブラウザに貼り付けてください:',
  },
};
