import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import Debug from 'debug';
import type { EmailMessage, MailSender } from '@crowi/plugin-api';
import type Crowi from 'src/crowi';
import { mailBodySource } from 'src/mail/html-body';
import { type MailCatalog, getMailCatalog } from 'src/mail/i18n';
import { createLogger } from 'src/util/logger';
import { isReservedAccountEmail } from 'src/util/reserved-account-email';

const debug = Debug('crowi:service:mail');

/**
 * Thrown by `MailService.getFrom()` when `mail:from` is unset —
 * distinguished from any other send failure (e.g. a transport error) so
 * the hono handler (`hono/handlers/admin/mail.ts`) can map it to the
 * dedicated `MAIL_FROM_NOT_CONFIGURED` wire error code instead of the
 * generic `MAIL_TEST_FAILED` (feature-core-config-readiness-and-mail).
 */
export class MailFromNotConfiguredError extends Error {
  constructor() {
    super('mail:from is not configured. Set it from the admin mail settings.');
    this.name = 'MailFromNotConfiguredError';
  }
}

/** Every recipient was a reserved address, so nothing was handed to the sender. The message names no address. */
export class NoDeliverableRecipientsError extends Error {
  readonly code = 'NO_DELIVERABLE_RECIPIENTS';

  constructor() {
    super('no recipient can receive this mail');
    this.name = 'NoDeliverableRecipientsError';
  }
}

/** Drop the addresses no mail can reach; `to`, `cc` and `bcc` keep what is left of them as they were. */
function deliverableRecipients(options: SendMailOptions): Pick<EmailMessage, 'to' | 'cc' | 'bcc'> {
  let dropped = 0;
  const keep = (value: string | string[] | undefined): string[] | undefined =>
    toArray(value)?.filter((address) => {
      if (!isReservedAccountEmail(address)) return true;
      dropped += 1;
      return false;
    });
  const to = keep(options.to) ?? [];
  const cc = keep(options.cc);
  const bcc = keep(options.bcc);
  if (dropped > 0 && to.length + (cc?.length ?? 0) + (bcc?.length ?? 0) === 0) throw new NoDeliverableRecipientsError();
  return { to, cc, bcc };
}

/**
 * HTML email types. Each maps 1:1 to a body in `src/mail/html-body.ts`,
 * a `views/mail/<name>.text` template AND a catalog section
 * (`MailCatalog[<name>]`), so the name alone resolves the bodies and
 * the i18n strings — no mapping table. Derived from the catalog
 * keys so a new section automatically extends this union.
 */
export type MailTemplateName = Exclude<keyof MailCatalog, 'common'>;

/**
 * High-level send options accepted by the core. The MailService resolves
 * everything sender-independent here — `from`, the subject, and the
 * rendered body (text + optional html) — so every mail sender driver
 * receives an identical `EmailMessage` and produces the same email
 * regardless of transport.
 */
export interface SendMailOptions {
  to: string | string[];
  /**
   * Subject. When omitted: for `htmlTemplate` the localized
   * `MailCatalog[name].subject` is used, otherwise "<app:title>からのメール".
   */
  subject?: string;
  /**
   * HTML email. Renders the `<name>` body (wrapped in
   * `views/mail/layout.html`) to html plus `<name>.text` to the text part, and
   * auto-injects the localized catalog as `vars.t`. Takes precedence
   * over `template` / `text`.
   */
  htmlTemplate?: MailTemplateName;
  /** Recipient language for `htmlTemplate` i18n (falls back to English). */
  lang?: string;
  /**
   * Legacy plain-text template path relative to `views/mail/` (e.g.
   * `'admin/userInvitation.txt'`). When set (and `htmlTemplate` is not),
   * the rendered template becomes the text body.
   */
  template?: string;
  /** Plain-text body, used when neither `htmlTemplate` nor `template` is given. */
  text?: string;
  /** Variables interpolated into the template (`{{ key }}` / `{{ a.b }}`). */
  vars?: Record<string, unknown>;
  html?: string;
  replyTo?: string;
  cc?: string | string[];
  bcc?: string | string[];
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for HTML text and for a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/**
 * Render a `{{ key }}` / `{{ nested.key }}` template against `vars`.
 * Intentionally minimal — a full template engine is out of scope. Unknown
 * keys resolve to an empty string.
 *
 * `format` is required so no caller can forget it: `'html'` escapes every
 * substituted value, because vars carry user-chosen strings (a
 * self-registered user's name reaches an admin's inbox) and must never
 * become markup; `'text'` is for the plain-text part and the subject, which
 * no client renders as HTML, so escaping there would show `&amp;` literally.
 */
export function renderTemplateString(template: string, vars: Record<string, unknown>, format: 'html' | 'text'): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) => {
    const value = key.split('.').reduce<unknown>((acc, part) => {
      if (acc != null && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
        return (acc as Record<string, unknown>)[part];
      }
      return undefined;
    }, vars);
    const str = value == null ? '' : String(value);
    return format === 'html' ? escapeHtml(str) : str;
  });
}

const ADDRESS = /[^\s<>"(),;:]+@[^\s<>"'(),;:]+/g;
const LINK = /https?:\/\/\S+/g;

/** What a failed send may put in the log: a server's answer often quotes the recipient, and the message holds the link. */
function failureLogData(err: unknown, options: SendMailOptions): Record<string, unknown> {
  const { code, responseCode } = (err ?? {}) as { code?: unknown; responseCode?: unknown };
  const recipients = [options.to, options.cc, options.bcc].flatMap((value) => toArray(value) ?? []).filter((address) => address !== '');
  const reason = recipients.reduce((text, address) => text.replaceAll(address, '[address]'), err instanceof Error ? err.message : String(err));
  return {
    reason: reason.replace(LINK, '[link]').replace(ADDRESS, '[address]'),
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof responseCode === 'number' ? { responseCode } : {}),
  };
}

const toArray = (value: string | string[] | undefined): string[] | undefined => {
  if (value == null) return undefined;
  return Array.isArray(value) ? value : [value];
};

/**
 * Core mail service. Owns *what* is sent; delegates *how* to the active
 * mail sender driver (resolved lazily from the plugin registry, since
 * the PluginManager bootstraps after this module is constructed).
 */
export class MailService {
  /** Cache of rendered-template *sources*, keyed by relative path. The
   * files are static after boot, so read each at most once. */
  private templateSourceCache = new Map<string, string>();

  constructor(private readonly crowi: Crowi) {}

  /**
   * The directory holding `views/mail/**` templates. A CLI's `rootDir` is the runner's directory, which has none, so
   * the ones shipped in this package are used there.
   */
  private get templateDir(): string {
    const own = path.join(this.crowi.rootDir, 'views', 'mail');
    return existsSync(own) ? own : path.join(__dirname, '../../views/mail');
  }

  private activeSender(): MailSender {
    const driver = this.crowi.getPlugins().active.mail;
    if (!driver) {
      throw new Error('Mail sender not registered. Install @crowi/plugin-mail-smtp (default) or another @crowi/plugin-mail-* plugin.');
    }
    return driver;
  }

  /**
   * Whether a mail could be sent at all: a sender is active and nothing mail needs is unset. Never throws, so
   * it answers `false` while the api is still booting.
   */
  isConfigured(): boolean {
    try {
      return Boolean(this.crowi.getPlugins().active.mail) && (this.crowi.pluginManager?.isMailReady() ?? false);
    } catch (err) {
      debug('mail readiness unavailable: %O', err);
      return false;
    }
  }

  /** Resolve the configured `mail:from`. Throws {@link MailFromNotConfiguredError} when unset. */
  getFrom(): string {
    const config = this.crowi.getConfig();
    const from = config?.crowi?.['mail:from'];
    if (!from) {
      throw new MailFromNotConfiguredError();
    }
    return from;
  }

  private defaultSubject(): string {
    const config = this.crowi.getConfig();
    const appTitle = config?.crowi?.['app:title'] || 'Crowi';
    return `${appTitle}からのメール`;
  }

  /** Read a template file (relative to `views/mail/`), caching the source. */
  private async loadTemplateSource(relativePath: string): Promise<string> {
    let raw = this.templateSourceCache.get(relativePath);
    if (raw === undefined) {
      raw = await fs.readFile(path.join(this.templateDir, relativePath), 'utf-8');
      this.templateSourceCache.set(relativePath, raw);
    }
    return raw;
  }

  async renderTemplate(template: string, vars: Record<string, unknown> = {}): Promise<string> {
    return renderTemplateString(await this.loadTemplateSource(template), vars, 'text');
  }

  /**
   * Render an HTML email to `{ html, text }`: put the body rows into the
   * layout, then expand `{{ vars }}` over the whole document, so every value
   * is escaped in one place. The `.text` sibling is expanded separately.
   */
  private async renderHtmlTemplate(name: MailTemplateName, vars: Record<string, unknown>): Promise<{ html: string; text: string }> {
    const [layout, textSource] = await Promise.all([this.loadTemplateSource('layout.html'), this.loadTemplateSource(`${name}.text`)]);
    return {
      html: renderTemplateString(layout.replace('<!--BODY-->', mailBodySource(name)), vars, 'html'),
      text: renderTemplateString(textSource, vars, 'text'),
    };
  }

  /**
   * Assemble and deliver an email through the active sender. Resolves
   * once the driver accepts the message; throws on a missing
   * sender/from or a transport error (the caller decides whether that
   * is fatal to the surrounding operation). Most callers answer the user
   * the same way whether or not the mail went out, so the failure is
   * logged here, where every mail passes.
   */
  async send(options: SendMailOptions): Promise<void> {
    try {
      await this.deliver(options);
    } catch (err) {
      createLogger('crowi:service:mail').warn('a mail could not be sent', failureLogData(err, options));
      throw err;
    }
  }

  private async deliver(options: SendMailOptions): Promise<void> {
    // Before anything is rendered or handed to the sender.
    const recipients = deliverableRecipients(options);
    const from = this.getFrom();

    let subject = options.subject;
    let text: string;
    let html = options.html;

    if (options.htmlTemplate) {
      const catalog = getMailCatalog(options.lang);
      const vars = { ...(options.vars ?? {}), t: catalog };
      // The catalog's subject and preheader may themselves reference
      // {{ appTitle }}, and variable expansion is a single pass, so resolve
      // both before the layout embeds them.
      subject = subject ?? renderTemplateString(catalog[options.htmlTemplate].subject, vars, 'text');
      const preheader = renderTemplateString(catalog[options.htmlTemplate].preheader, vars, 'text');
      const rendered = await this.renderHtmlTemplate(options.htmlTemplate, { ...vars, subject, preheader });
      html = rendered.html;
      text = rendered.text;
    } else {
      text = options.template ? await this.renderTemplate(options.template, options.vars) : (options.text ?? '');
    }

    const message: EmailMessage = {
      to: recipients.to,
      from,
      subject: subject || this.defaultSubject(),
      text,
      html,
      replyTo: options.replyTo,
      cc: recipients.cc,
      bcc: recipients.bcc,
    };

    // No address or subject: this line runs for every account, imported ones included.
    debug('sending mail to %d recipient(s)', [message.to].flat().length);
    await this.activeSender().send(message);
  }

  /**
   * Send the branded HTML test message to `to` through the active
   * sender. Used by the admin mail settings page to verify the
   * currently-configured sender — and that every sender renders the
   * same template — end-to-end.
   */
  async sendTest(to: string, lang?: string): Promise<void> {
    await this.send({ to, htmlTemplate: 'test', lang, vars: this.brandVars() });
  }

  /**
   * Security notification that the recipient's password was changed.
   * Fire-and-forget at the call site (a notification failure must not
   * fail the password change itself).
   */
  async sendPasswordChangedNotice(to: string, lang?: string): Promise<void> {
    await this.send({ to, htmlTemplate: 'passwordChanged', lang, vars: this.brandVars() });
  }

  /** Security notification that a passkey was added to, or removed from, the recipient's account. */
  async sendPasskeyNotice(to: string, lang: string | undefined, action: 'added' | 'removed'): Promise<void> {
    await this.send({ to, htmlTemplate: action === 'added' ? 'passkeyAdded' : 'passkeyRemoved', lang, vars: this.brandVars() });
  }

  /** Security notification that an administrator removed the recipient's two-factor authentication and passkeys. */
  async sendTwoFactorRemovedNotice(to: string, lang: string | undefined, passkeysRemoved: boolean): Promise<void> {
    await this.send({ to, htmlTemplate: passkeysRemoved ? 'twoFactorRemovedWithPasskeys' : 'twoFactorRemoved', lang, vars: this.brandVars() });
  }

  /** The password-reset link an administrator sent to the account's owner. */
  async sendAdminPasswordResetLink(to: string, lang: string | undefined, resetUrl: string): Promise<void> {
    await this.send({ to, htmlTemplate: 'adminPasswordReset', lang, vars: { ...this.brandVars(), resetUrl } });
  }

  /** Brand vars (appTitle / appUrl / logoUrl) shared by every template. */
  brandVars(): Record<string, unknown> {
    const config = this.crowi.getConfig();
    const appUrl = this.crowi.getBaseUrl() || '';
    return {
      appTitle: config?.crowi?.['app:title'] || 'Crowi',
      appUrl,
      logoUrl: appUrl ? `${appUrl}/logo/500w.png` : '',
    };
  }
}
