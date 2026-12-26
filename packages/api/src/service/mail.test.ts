/**
 * Unit tests for the core MailService. The active mail sender is a fake
 * driver injected via a stub Crowi, so these tests exercise the
 * sender-independent assembly (from / subject / template) without any
 * real transport.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EmailMessage, MailSender } from '@crowi/plugin-api';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { loadParse5Runtime } from 'src/artifact/ingest';
import { getMailCatalog } from 'src/mail/i18n';
import { captureWarnings } from 'src/test/capture-warnings';
import { MailFromNotConfiguredError, MailService, type MailTemplateName, renderTemplateString } from './mail';

function fakeSender(): MailSender & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
    },
  };
}

function makeCrowi(opts: { from?: string; appTitle?: string; mail: MailSender | null; rootDir?: string }): any {
  return {
    rootDir: opts.rootDir ?? '/tmp',
    getConfig: () => ({ crowi: { 'mail:from': opts.from ?? '', 'app:title': opts.appTitle ?? '', 'app:url': 'https://wiki.example.com' } }),
    getBaseUrl: () => 'https://wiki.example.com',
    getPlugins: () => ({ active: { mail: opts.mail } }),
  };
}

describe('renderTemplateString', () => {
  it('interpolates flat and nested keys, trims whitespace inside braces', () => {
    const out = renderTemplateString('Hi {{ name }} <{{ user.email }}>', { name: 'Bob', user: { email: 'b@x.io' } }, 'text');
    expect(out).toBe('Hi Bob <b@x.io>');
  });

  it('renders unknown keys as empty string', () => {
    expect(renderTemplateString('a={{ missing }}b', {}, 'text')).toBe('a=b');
  });

  it("escapes values only in 'html' format", () => {
    const vars = { name: `<b>"Tom" & 'Jerry'</b>` };
    expect(renderTemplateString('{{ name }}', vars, 'html')).toBe('&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;');
    expect(renderTemplateString('{{ name }}', vars, 'text')).toBe(vars.name);
  });
});

describe('MailService.isConfigured', () => {
  const configured = (opts: { mail: MailSender | null; ready?: boolean; booting?: boolean }) => {
    const crowi = makeCrowi({ from: 'f@example.com', mail: opts.mail });
    crowi.pluginManager = opts.ready === undefined ? null : { isMailReady: () => opts.ready };
    if (opts.booting) {
      crowi.getPlugins = () => {
        throw new Error('PluginManager has not been bootstrapped yet');
      };
    }
    return new MailService(crowi).isConfigured();
  };

  it('is true only with an active sender and nothing mail needs unset, and never throws', () => {
    expect(configured({ mail: fakeSender(), ready: true })).toBe(true);
    expect(configured({ mail: null, ready: true })).toBe(false);
    expect(configured({ mail: fakeSender(), ready: false })).toBe(false);
    expect(configured({ mail: fakeSender() })).toBe(false);
    expect(configured({ mail: fakeSender(), ready: true, booting: true })).toBe(false);
  });
});

describe('a mail that could not be sent', () => {
  const failingWith = (err: Error): MailSender => ({
    async send() {
      throw err;
    },
  });

  it('is still an error to the caller, and leaves its cause in the log without the address or the link', async () => {
    const warnings = captureWarnings();
    const err = Object.assign(new Error('Rejected: <U@example.com>, u@example.com, <"john doe"@example.com>, see https://mx.example.net/?u=taro'), {
      code: 'EENVELOPE',
      responseCode: 550,
    });
    const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: failingWith(err) }));

    await expect(
      svc.send({ to: ['u@example.com', '"john doe"@example.com'], subject: 'Reset', text: 'https://wiki.example.com/reset?token=abc' }),
    ).rejects.toBe(err);

    const [record, ...rest] = warnings;
    expect(rest).toEqual([]);
    expect(record.data).toMatchObject({ code: 'EENVELOPE', responseCode: 550, reason: 'Rejected: <[address]>, [address], <[address]>, see [link]' });
    expect(JSON.stringify(record)).not.toMatch(/u@example\.com|john|taro|token=abc/i);
  });

  it('is logged when no sender or from address is set up', async () => {
    const warnings = captureWarnings();
    await expect(new MailService(makeCrowi({ from: 'f@example.com', mail: null })).send({ to: 'u@example.com', text: 'x' })).rejects.toThrow();
    await expect(new MailService(makeCrowi({ mail: fakeSender() })).send({ to: 'u@example.com', text: 'x' })).rejects.toThrow(MailFromNotConfiguredError);
    expect(warnings).toHaveLength(2);
  });
});

describe('MailService', () => {
  it('assembles an EmailMessage with the configured from and default subject', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'noreply@example.com', appTitle: 'MyWiki', mail: sender }));

    await svc.send({ to: 'u@example.com', text: 'hello' });

    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toEqual(
      expect.objectContaining({
        to: ['u@example.com'],
        from: 'noreply@example.com',
        subject: 'MyWikiからのメール',
        text: 'hello',
      }),
    );
  });

  it('uses an explicit subject over the default', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: sender }));
    await svc.send({ to: 'u@example.com', subject: 'Custom', text: 'x' });
    expect(sender.sent[0].subject).toBe('Custom');
  });

  it('renders a template file into the body', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crowi-mail-'));
    await fs.mkdir(path.join(tmpDir, 'views', 'mail'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'views', 'mail', 'greet.txt'), 'Hello {{ name }}', 'utf-8');

    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: sender, rootDir: tmpDir }));
    await svc.send({ to: 'u@example.com', template: 'greet.txt', vars: { name: 'World' } });

    expect(sender.sent[0].text).toBe('Hello World');
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('throws MailFromNotConfiguredError when from is not configured (feature-core-config-readiness-and-mail AC-5)', async () => {
    const svc = new MailService(makeCrowi({ from: '', mail: fakeSender() }));
    await expect(svc.send({ to: 'u@example.com', text: 'x' })).rejects.toThrow(MailFromNotConfiguredError);
    await expect(svc.send({ to: 'u@example.com', text: 'x' })).rejects.toThrow(/mail:from is not configured/);
  });

  it('getFrom() throws the same MailFromNotConfiguredError directly', () => {
    const svc = new MailService(makeCrowi({ from: '', mail: fakeSender() }));
    expect(() => svc.getFrom()).toThrow(MailFromNotConfiguredError);
  });

  it('throws when no mail sender is active', async () => {
    const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: null }));
    await expect(svc.send({ to: 'u@example.com', text: 'x' })).rejects.toThrow(/Mail sender not registered/);
  });

  it('sendTest dispatches the branded HTML test mail to the given address', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: path.join(__dirname, '..', '..') }));
    await svc.sendTest('admin@example.com');
    const msg = sender.sent[0];
    expect(msg).toEqual(expect.objectContaining({ to: ['admin@example.com'], from: 'f@example.com' }));
    expect(msg.html).toContain('Your mail settings are working');
    expect(msg.text.length).toBeGreaterThan(0);
  });
});

describe('MailService HTML templates', () => {
  // The real templates live under packages/api/views/mail; point rootDir there.
  const apiRoot = path.join(__dirname, '..', '..');

  it('renders the invite html with the CTA link, app title, and English copy', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'noreply@example.com', appTitle: 'MyWiki', mail: sender, rootDir: apiRoot }));

    await svc.send({
      to: 'invitee@example.com',
      htmlTemplate: 'invite',
      vars: {
        inviteUrl: 'https://wiki.example.com/invite/accept?token=abc',
        appTitle: 'MyWiki',
        appUrl: 'https://wiki.example.com',
        logoUrl: 'https://wiki.example.com/logo.png',
      },
    });

    const msg = sender.sent[0];
    expect(msg.html).toBeDefined();
    expect(msg.html).toContain('https://wiki.example.com/invite/accept?token=abc');
    expect(msg.html).toContain('You&#39;ve been invited');
    expect(msg.html).toContain('MyWiki');
    // text part is non-empty and carries the URL
    expect(msg.text).toContain('https://wiki.example.com/invite/accept?token=abc');
    // subject pulled from the catalog with appTitle interpolated
    expect(msg.subject).toBe("You're invited to MyWiki");
  });

  it('localizes to Japanese when lang=ja', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'MyWiki', mail: sender, rootDir: apiRoot }));
    await svc.send({ to: 'x@example.com', htmlTemplate: 'invite', lang: 'ja', vars: { inviteUrl: 'https://w/i', appTitle: 'MyWiki', appUrl: 'https://w' } });
    const msg = sender.sent[0];
    expect(msg.html).toContain('招待が届いています');
    expect(msg.subject).toBe('MyWiki への招待');
  });

  it("falls back to English for regional variants ('en-US')", async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    await svc.send({ to: 'x@example.com', htmlTemplate: 'invite', lang: 'en-US', vars: { inviteUrl: 'https://w/i', appTitle: 'W', appUrl: 'https://w' } });
    expect(sender.sent[0].html).toContain('You&#39;ve been invited');
  });

  it.each([
    ['test', {}, 'Your mail settings are working'],
    ['passwordChanged', {}, 'Your password was changed'],
    ['adminApprovalPending', { createdUserName: 'New User', createdUserEmail: 'new@example.com', adminUsersUrl: 'https://w/admin/users' }, 'awaiting approval'],
    ['emailChange', { confirmUrl: 'https://w/confirm-email?token=abc' }, 'Confirm your new email'],
    ['adminPasswordReset', { resetUrl: 'https://w/reset-password?token=abc' }, 'An administrator arranged a password reset'],
  ])('renders the %s template to html + text', async (template, extraVars, needle) => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    // biome-ignore lint/suspicious/noExplicitAny: template name is parameterized in the test
    await svc.send({ to: 'x@example.com', htmlTemplate: template as any, vars: { appTitle: 'W', appUrl: 'https://w', ...extraVars } });
    const msg = sender.sent[0];
    expect(msg.html).toContain(needle);
    expect(msg.text.length).toBeGreaterThan(0);
    expect(msg.subject.length).toBeGreaterThan(0);
  });

  it.each([
    ['added', undefined, 'A passkey was added'],
    ['removed', 'en', 'A passkey was removed'],
    ['added', 'ja', 'パスキーが追加されました'],
    ['removed', 'ja', 'パスキーが削除されました'],
  ] as const)('sends the %s passkey notice (%s)', async (action, lang, needle) => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    jest.spyOn(svc, 'brandVars').mockReturnValue({ appTitle: 'W', appUrl: 'https://w' });
    await svc.sendPasskeyNotice('x@example.com', lang, action);
    const msg = sender.sent[0];
    expect(msg.html).toContain(needle);
    expect(msg.text).toContain(needle);
    expect(msg.subject).toContain('W');
  });

  it.each([
    [false, 'en', 'Two-step verification was removed from your W account', 'An administrator removed every authenticator app', 'Your passkeys no longer work'],
    [true, 'en', 'Two-step verification was removed from your W account', 'An administrator removed every authenticator app', 'Your passkeys no longer work'],
    [false, 'ja', 'W の 2 段階認証が解除されました', '管理者が、あなたのアカウントの認証アプリ', '登録していたパスキーは使えなくなりました'],
    [true, 'ja', 'W の 2 段階認証が解除されました', '管理者が、あなたのアカウントの認証アプリ', '登録していたパスキーは使えなくなりました'],
  ])('sends the two-factor removal notice (passkeys removed: %s, %s)', async (passkeysRemoved, lang, subject, intro, note) => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    jest.spyOn(svc, 'brandVars').mockReturnValue({ appTitle: 'W', appUrl: 'https://w' });
    await svc.sendTwoFactorRemovedNotice('x@example.com', lang, passkeysRemoved);
    const msg = sender.sent[0];
    expect(msg.subject).toBe(subject);
    for (const body of [msg.html, msg.text]) {
      expect(body).toContain(intro);
      if (passkeysRemoved) expect(body).toContain(note);
      else expect(body).not.toContain(note);
    }
  });

  it('embeds the link in the adminApprovalPending and emailChange templates', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    await svc.send({
      to: 'admin@example.com',
      htmlTemplate: 'adminApprovalPending',
      vars: { appTitle: 'W', appUrl: 'https://w', createdUserName: 'New User', createdUserEmail: 'new@example.com', adminUsersUrl: 'https://w/admin/users' },
    });
    expect(sender.sent[0].html).toContain('https://w/admin/users');
    expect(sender.sent[0].html).toContain('new@example.com');
  });

  it('escapes a self-registered name so it cannot inject markup into the admin approval mail', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'W', mail: sender, rootDir: apiRoot }));
    const createdUserName = '<a href="https://evil.example">click</a></div></td></tr><tr><td><a href="https://evil.example/btn">Approve</a>';
    await svc.send({
      to: 'admin@example.com',
      htmlTemplate: 'adminApprovalPending',
      vars: { appTitle: 'W', appUrl: 'https://w', createdUserName, createdUserEmail: 'x"@example.com', adminUsersUrl: 'https://w/admin/users' },
    });
    const msg = sender.sent[0];
    expect(msg.html).not.toContain('evil.example">');
    expect(msg.html).not.toMatch(/<a [^>]*href="https:\/\/evil\.example/);
    expect(msg.html).not.toContain('https://evil.example/btn"');
    expect(msg.html).toContain('&lt;a href=&quot;https://evil.example&quot;&gt;click&lt;/a&gt;');
    expect(msg.html).toContain('x&quot;@example.com');
    // the plain-text part and the subject are not HTML, so they keep the name as typed
    expect(msg.text).toContain(createdUserName);
    expect(msg.subject).toBe('A new user is awaiting approval on W');
  });

  it('attribute-escapes URL variables without breaking the link, and leaves the text part and subject unescaped', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'R&D <Wiki>', mail: sender, rootDir: apiRoot }));
    await svc.send({
      to: 'x@example.com',
      htmlTemplate: 'invite',
      vars: { appTitle: 'R&D <Wiki>', appUrl: 'https://w', inviteUrl: 'https://w/invite/accept?token=a&b="c' },
    });
    const msg = sender.sent[0];
    expect(msg.html).toContain('href="https://w/invite/accept?token=a&amp;b=&quot;c"');
    expect(msg.html).not.toContain('b="c');
    expect(msg.html).toContain('R&amp;D &lt;Wiki&gt;');
    expect(msg.text).toContain('https://w/invite/accept?token=a&b="c');
    expect(msg.text).toContain('R&D <Wiki>');
    expect(msg.subject).toBe("You're invited to R&D <Wiki>");
  });

  it.each(
    Object.keys(getMailCatalog('ja')).filter((name) => name !== 'common') as MailTemplateName[],
  )('fills the title and the inbox preview line of the %s template', async (name) => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', appTitle: 'R&D', mail: sender, rootDir: apiRoot }));
    await svc.send({ to: 'x@example.com', htmlTemplate: name, lang: 'ja', vars: { appTitle: 'R&D', appUrl: 'https://w' } });
    const { html, subject } = sender.sent[0];
    expect(subject).toContain('R&D');
    expect(html).toContain(`<title>${subject.replace('&', '&amp;')}</title>`);
    expect(html).toContain(getMailCatalog('ja')[name].preheader);
  });

  it('uses an explicit subject as the title', async () => {
    const sender = fakeSender();
    const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: sender, rootDir: apiRoot }));
    await svc.send({ to: 'x@example.com', htmlTemplate: 'test', subject: 'Custom', vars: { appTitle: 'W' } });
    expect(sender.sent[0].subject).toBe('Custom');
    expect(sender.sent[0].html).toContain('<title>Custom</title>');
  });

  describe.each(['en', 'ja'])('every template in %s', (lang) => {
    const hostile = (label: string) => `${label}"><img src=x onerror=alert(1)>&'{{ appUrl }}`;
    const link = `https://w/path?token=a&next="b"<c>'d'`;
    const urlKeys: Record<MailTemplateName, string | null> = {
      invite: 'inviteUrl',
      activation: 'activationUrl',
      passwordReset: 'resetUrl',
      adminPasswordReset: 'resetUrl',
      emailChange: 'confirmUrl',
      adminApprovalPending: 'adminUsersUrl',
      passwordChanged: null,
      twoFactorRemoved: null,
      twoFactorRemovedWithPasskeys: null,
      test: null,
    };

    const collect = (node: DefaultTreeAdapterTypes.Node, out: { text: string; elements: DefaultTreeAdapterTypes.Element[] }) => {
      if ('value' in node) out.text += node.value;
      if ('tagName' in node) out.elements.push(node);
      if ('childNodes' in node) for (const child of node.childNodes) collect(child, out);
      return out;
    };
    const attr = (el: DefaultTreeAdapterTypes.Element, name: string) => el.attrs.find((a) => a.name === name)?.value;

    it.each(
      Object.entries(urlKeys) as Array<[MailTemplateName, string | null]>,
    )('%s shows its copy and values as text, and links exactly its URL', async (name, urlKey) => {
      const sender = fakeSender();
      const svc = new MailService(makeCrowi({ from: 'f@example.com', mail: sender, rootDir: apiRoot }));
      const appUrl = 'https://w/?a=1&b="2"';
      await svc.send({
        to: 'x@example.com',
        htmlTemplate: name,
        lang,
        vars: {
          appTitle: hostile('title'),
          appUrl,
          logoUrl: 'https://w/logo.png?a=1&b=2',
          createdUserName: hostile('name'),
          createdUserEmail: hostile('email'),
          ...(urlKey ? { [urlKey]: link } : {}),
        },
      });
      const { html = '', text: plain } = sender.sent[0];
      const { text, elements } = collect(loadParse5Runtime().parse(html), { text: '', elements: [] });

      const { common, [name]: copy } = getMailCatalog(lang);
      const { heading, intro, cta, expiresNote, ignoreNote } = copy;
      const shared = [heading, intro, cta, expiresNote, ignoreNote].filter((line) => line !== undefined);
      for (const line of [...shared, common.footerTagline, ...(urlKey ? [common.linkFallback] : [])]) expect(text).toContain(line);
      for (const line of [...shared, hostile('title'), appUrl, ...(urlKey ? [link] : [])]) expect(plain).toContain(line);
      if (name === 'adminApprovalPending') {
        expect(text).toContain(`${hostile('name')}${hostile('email')}`);
        expect(plain).toContain(`${hostile('name')} <${hostile('email')}>`);
      }
      // A value is never scanned again, so the only braces left are the ones the values carry.
      expect(html.split('{{')).toHaveLength(html.split('onerror').length);
      expect(text).toContain(hostile('title'));

      const hrefs = elements.filter((el) => el.tagName === 'a').map((el) => attr(el, 'href'));
      expect(hrefs).toEqual(urlKey ? [link, link, appUrl] : [appUrl]);
      if (urlKey) expect(text).toContain(link);
      const images = elements.filter((el) => el.tagName === 'img');
      expect(images.map((el) => [attr(el, 'src'), attr(el, 'alt')])).toEqual([['https://w/logo.png?a=1&b=2', hostile('title')]]);
      // Opening a mail must not make the client fetch anything but the wiki's own logo.
      expect(elements.filter((el) => el.tagName === 'link')).toEqual([]);
      expect(html).not.toContain('@import');
    });
  });
});
