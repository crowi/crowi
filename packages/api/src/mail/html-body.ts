import type { MailCatalog } from './i18n';

type MailName = Exclude<keyof MailCatalog, 'common'>;

const FONT_FAMILY = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans JP',Helvetica,Arial,sans-serif";
const ACCENT = '#3b6e72';
const TEXT = '#2b2f33';
const MUTED = '#6b7280';
const FAINT = '#9aa0a6';
const RULE = '#eceef0';

/*
 * Each block is one row of the card's table. Styles are inlined because some
 * clients drop `<style>`, and blocks take template source (`{{ key }}`), never
 * values: `renderTemplateString` is the single place that escapes.
 */
const row = (align: 'left' | 'center', padding: string, content: string): string =>
  `<tr><td align="${align}" style="font-size:0px;padding:${padding};word-break:break-word;">${content}</td></tr>`;

const text = (source: string, padding: string, style: { size?: number; bold?: boolean; color?: string } = {}): string =>
  row(
    'left',
    padding,
    `<div style="font-family:${FONT_FAMILY};font-size:${style.size ?? 15}px;${style.bold ? 'font-weight:700;' : ''}line-height:1.7;text-align:left;color:${style.color ?? TEXT};">${source}</div>`,
  );

const heading = (source: string): string => text(source, '24px 24px 8px', { size: 20, bold: true });

const button = (href: string, label: string, padding: string): string =>
  row(
    'center',
    padding,
    `<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:separate;line-height:100%;"><tbody><tr><td align="center" bgcolor="${ACCENT}" role="presentation" style="border:none;border-radius:8px;cursor:auto;mso-padding-alt:12px 28px;background:${ACCENT};" valign="middle"><a href="${href}" style="display:inline-block;background:${ACCENT};color:#ffffff;font-family:${FONT_FAMILY};font-size:15px;font-weight:600;line-height:120%;margin:0;text-decoration:none;text-transform:none;padding:12px 28px;mso-padding-alt:0px;border-radius:8px;" target="_blank">${label}</a></td></tr></tbody></table>`,
  );

const linkFallback = (href: string, padding: string): string =>
  text(`{{ t.common.linkFallback }}<br><a href="${href}" style="color:${ACCENT};word-break:break-all;">${href}</a>`, padding, { size: 13, color: MUTED });

// Outlook ignores the `<p>` border, so it gets a table of the card's inner width instead.
const divider = (padding: string): string =>
  row(
    'center',
    padding,
    `<p style="border-top:solid 4px ${RULE};font-size:1px;margin:0px auto;width:100%;"></p><!--[if mso | IE]><table align="center" border="0" cellpadding="0" cellspacing="0" style="border-top:solid 4px ${RULE};font-size:1px;margin:0px auto;width:504px;" role="presentation" width="504px"><tr><td style="height:0;line-height:0;"> &nbsp;</td></tr></table><![endif]-->`,
  );

const finePrint = (source: string, padding: string): string => text(source, padding, { size: 12, color: FAINT });

/** A mail whose point is one expiring link. */
const linkMail = (name: MailName, urlKey: string): string[] => [
  heading(`{{ t.${name}.heading }}`),
  text(`{{ t.${name}.intro }}`, '0 24px 16px'),
  button(`{{ ${urlKey} }}`, `{{ t.${name}.cta }}`, '8px 24px 20px'),
  text(`{{ t.${name}.expiresNote }}`, '0 24px 4px', { size: 13, color: MUTED }),
  linkFallback(`{{ ${urlKey} }}`, '0 24px 8px'),
  divider('12px 24px'),
  finePrint(`{{ t.${name}.ignoreNote }}`, '0 24px 16px'),
];

/** A security notice: nothing to press, only what happened and what to do if it was someone else. */
const noticeMail = (name: MailName): string[] => [
  heading(`{{ t.${name}.heading }}`),
  text(`{{ t.${name}.intro }}`, '0 24px 16px'),
  divider('4px 24px'),
  finePrint(`{{ t.${name}.ignoreNote }}`, '8px 24px 16px'),
];

const BODIES: Record<MailName, string[]> = {
  invite: linkMail('invite', 'inviteUrl'),
  activation: linkMail('activation', 'activationUrl'),
  passwordReset: linkMail('passwordReset', 'resetUrl'),
  adminPasswordReset: linkMail('adminPasswordReset', 'resetUrl'),
  emailChange: linkMail('emailChange', 'confirmUrl'),
  adminApprovalPending: [
    heading('{{ t.adminApprovalPending.heading }}'),
    text('{{ t.adminApprovalPending.intro }}', '0 24px 8px'),
    text(`<strong>{{ createdUserName }}</strong><br><span style="color:${MUTED};">{{ createdUserEmail }}</span>`, '0 24px 16px'),
    button('{{ adminUsersUrl }}', '{{ t.adminApprovalPending.cta }}', '0 24px 20px'),
    linkFallback('{{ adminUsersUrl }}', '0 24px 16px'),
  ],
  passwordChanged: noticeMail('passwordChanged'),
  passkeyAdded: noticeMail('passkeyAdded'),
  passkeyRemoved: noticeMail('passkeyRemoved'),
  twoFactorRemoved: noticeMail('twoFactorRemoved'),
  twoFactorRemovedWithPasskeys: noticeMail('twoFactorRemovedWithPasskeys'),
  test: [heading('{{ t.test.heading }}'), text('{{ t.test.intro }}', '0 24px 24px')],
};

/** The card rows of a mail as template source, for the `<!--BODY-->` slot of `views/mail/layout.html`. */
export function mailBodySource(name: MailName): string {
  return BODIES[name].join('\n');
}
