import { type Browser, type BrowserContext, type CDPSession, type Locator, type Page } from '@playwright/test';
import { generate } from 'otplib';
import { accessTokenFromContext, createPageViaApi, getPageBody, inviteUsersViaApi } from '../src/api';
import { loginViaUI } from '../src/auth';
import { E2E_API_URL, E2E_WEB_URL, type E2eUserCredentials } from '../src/config';
import { expect, test } from '../src/fixtures';
import { extractInviteLink, waitForLatestMessageTo } from '../src/mailpit';
import { EditorPage } from '../src/pages/editor-page';
import { InviteAcceptPage } from '../src/pages/invite-accept-page';
import { fulfillJson } from '../src/stub';

/** The wording exists in both languages; the account's saved language picks which is shown. */
const TEXT = {
  add: /^(パスキーを追加|Add a passkey)$/,
  signIn: /^(パスキーでサインイン|Sign in with a passkey)$/,
  nameLabel: /^(パスキーの名前|Passkey name)$/,
  save: /^(パスキーを保存|Save passkey)$/,
  close: /^(閉じる|Close)$/,
  added: /パスキーを追加しました。|Passkey added\./,
  duplicate: /この端末には登録済みのパスキーがあります|A passkey is already registered on this device/,
  refused: /パスキーでサインインできませんでした|Couldn't sign in with a passkey/,
  renameNamed: (name: string) => new RegExp(`「${name}」の名前を変更|Rename “${name}”`),
  removeNamed: (name: string) => new RegExp(`「${name}」を削除|Remove “${name}”`),
  rename: /^(名前を変更|Rename)$/,
  remove: /^(削除|Remove)$/,
  renamed: /名前を変更しました。|Passkey renamed\./,
  removed: /パスキーを削除しました。|Passkey removed\./,
  twoFactorEnable: /^(2 段階認証を有効にする|Turn on two-step verification)$/,
  twoFactorConfirm: /^(確認して有効にする|Verify and turn on)$/,
  twoFactorSaved: /^(保存しました|I saved them)$/,
  useBackup: /^(予備のコードを使う|Use a backup code)$/,
  backupLabel: /^(予備のコード|Backup code)$/,
  sessionExpired: /セッションの有効期限が切れました|Your session has expired/,
  otherAccount: /編集を始めたアカウントと異なります|different account from the one that started editing/,
  otherTab: /サインイン画面を別のタブで開く|Open the sign-in page in a new tab/,
};

const PASSWORD = 'e2e-Passkey-pw-1!';
const PASSKEY_OPTIONS_URL = `${E2E_API_URL}/api/auth/passkeys/options`;
const RUN = Date.now().toString(36);

const credentialsFor = (tag: string): E2eUserCredentials => ({
  username: `pk-${tag}-${RUN}`,
  name: `Passkey ${tag}`,
  email: `pk-${tag}-${RUN}@dev.crowi.wiki`,
  password: PASSWORD,
});

/** A dedicated account per case, so the shared fixture users' sign-in state is never touched. */
async function invitePasskeyUser(browser: Browser, admin: BrowserContext, tag: string) {
  const credentials = credentialsFor(tag);
  await inviteUsersViaApi(admin, [credentials.email]);
  const link = extractInviteLink(await waitForLatestMessageTo(credentials.email));
  const context = await browser.newContext();
  const page = await context.newPage();
  await new InviteAcceptPage(page).acceptInvite(link, credentials);
  // A password sign-in is the recent local proof that renaming and removing want.
  await signOut(page);
  await loginViaUI(page, credentials);
  return { context, page, credentials };
}

interface Authenticator {
  page: Page;
  cdp: CDPSession;
  id: string;
  presence: (enabled: boolean) => Promise<void>;
}

async function withVirtualAuthenticator(page: Page, options: { cdp?: CDPSession; transport?: 'internal' | 'usb'; presence?: boolean } = {}) {
  const cdp = options.cdp ?? (await page.context().newCDPSession(page));
  if (!options.cdp) await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: options.transport ?? 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: options.presence ?? true,
    },
  });
  const authenticator: Authenticator = {
    page,
    cdp,
    id: authenticatorId,
    presence: async (enabled) => {
      await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled });
    },
  };
  return authenticator;
}

const signOut = async (page: Page) => {
  await page.evaluate(() => window.localStorage.clear());
  await page.context().clearCookies();
  await page.goto('/login');
};

const passkeyCard = (page: Page): Locator => page.locator('[data-slot="card"]').filter({ has: page.locator('#passkeys') });

async function openSecurity(page: Page): Promise<void> {
  await page.goto('/me?tab=security');
  await expect(passkeyCard(page).getByRole('button', { name: TEXT.add })).toBeEnabled({ timeout: 30_000 });
}

/** Opens the add dialog and proves the owner with the password, leaving the browser prompt to the authenticator. */
async function startAdding(page: Page, proof: { backupCode?: string } = {}): Promise<Locator> {
  await passkeyCard(page).getByRole('button', { name: TEXT.add }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type="password"]').fill(PASSWORD);
  if (proof.backupCode) {
    await dialog.getByRole('button', { name: TEXT.useBackup }).click();
    await dialog.getByLabel(TEXT.backupLabel).fill(proof.backupCode);
  }
  await dialog.getByRole('button', { name: TEXT.add }).click();
  return dialog;
}

async function addPasskey(page: Page, name: string, proof: { backupCode?: string } = {}): Promise<void> {
  const dialog = await startAdding(page, proof);
  await dialog.getByLabel(TEXT.nameLabel).fill(name);
  await dialog.getByRole('button', { name: TEXT.save }).click();
  await expect(dialog.getByText(TEXT.added).first()).toBeVisible();
  await dialog.getByRole('button', { name: TEXT.close }).first().click();
  await expect(passkeyCard(page).getByText(name, { exact: true })).toBeVisible();
}

/**
 * The sign-in screen also waits for a passkey behind its email field, and a virtual authenticator with presence on
 * answers that wait at once, signing in before the button can be pressed. So presence stays off until the press has
 * ended the wait, and the button's own request is held until presence is on.
 *
 * Holding the requests lets the ended wait's one still reach the server together with the button's. Without the binding
 * cookie each would set its own, and the sign-in is refused when the wrong one is stored last, so the browser gets the
 * cookie first and both requests carry it.
 */
async function pressSignIn(target: Page | Locator, authenticator: Authenticator): Promise<void> {
  let release = () => {};
  const answerable = new Promise<void>((resolve) => {
    release = resolve;
  });
  await authenticator.page.route(PASSKEY_OPTIONS_URL, async (route) => {
    await answerable;
    await route.continue();
  });
  // Not a request of the page, so the hold above does not apply to it.
  const primed = await authenticator.page.request.post(PASSKEY_OPTIONS_URL, { headers: { origin: E2E_WEB_URL }, data: {} });
  expect(primed.ok()).toBe(true);
  await target.getByRole('button', { name: TEXT.signIn }).click();
  await authenticator.presence(true);
  release();
}

async function signOutHoldingPresence(page: Page, authenticator: Authenticator): Promise<void> {
  await authenticator.presence(false);
  await signOut(page);
}

/** Asks the browser directly, with no part of the app in between. */
const canAnswer = (page: Page, mediation: 'conditional' | 'optional') =>
  page.evaluate(async (mediation) => {
    try {
      const publicKey = { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: 'localhost' };
      return (await navigator.credentials.get({ mediation, publicKey, signal: AbortSignal.timeout(5000) })) !== null;
    } catch {
      return false;
    }
  }, mediation);

async function signInWithPasskey(page: Page, authenticator: Authenticator, username: string): Promise<void> {
  await pressSignIn(page, authenticator);
  await expect(page).toHaveURL(new RegExp(`/user/${username}$`), { timeout: 30_000 });
}

test.describe('passkeys', () => {
  test.describe.configure({ timeout: 120_000 });

  test('registers, signs in, refuses the same authenticator, renames and removes', async ({ browser, adminPage }) => {
    const { context, page, credentials } = await invitePasskeyUser(browser, adminPage.context(), 'manage');
    const authenticator = await withVirtualAuthenticator(page);
    await openSecurity(page);
    await addPasskey(page, 'Laptop');

    // The same authenticator is excluded, and the key already there keeps working.
    const duplicate = await startAdding(page);
    await expect(duplicate.getByText(TEXT.duplicate)).toBeVisible();
    await duplicate.getByRole('button', { name: TEXT.close }).first().click();
    await signOutHoldingPresence(page, authenticator);
    await signInWithPasskey(page, authenticator, credentials.username);

    await openSecurity(page);
    await passkeyCard(page)
      .getByRole('button', { name: TEXT.renameNamed('Laptop') })
      .click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel(TEXT.nameLabel).fill('Desk');
    await dialog.getByRole('button', { name: TEXT.rename }).click();
    await expect(dialog.getByText(TEXT.renamed)).toBeVisible();
    await dialog.getByRole('button', { name: TEXT.close }).first().click();
    await expect(passkeyCard(page).getByText('Desk', { exact: true })).toBeVisible();

    await passkeyCard(page)
      .getByRole('button', { name: TEXT.removeNamed('Desk') })
      .click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: TEXT.remove }).click();
    await expect(dialog.getByText(TEXT.removed)).toBeVisible();
    await dialog.getByRole('button', { name: TEXT.close }).first().click();
    await expect(passkeyCard(page).getByText('Desk', { exact: true })).toHaveCount(0);

    await signOutHoldingPresence(page, authenticator);
    await pressSignIn(page, authenticator);
    await expect(page.getByText(TEXT.refused)).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    await context.close();
  });

  test('signs in from the autofill of the email field', async ({ browser, adminPage }) => {
    const { context, page, credentials } = await invitePasskeyUser(browser, adminPage.context(), 'autofill');
    const authenticator = await withVirtualAuthenticator(page);
    await openSecurity(page);
    await addPasskey(page, 'Autofill key');
    await signOutHoldingPresence(page, authenticator);
    // A page where the app is not waiting already: the browser allows one request at a time.
    await page.goto('/forgot-password');
    await authenticator.presence(true);
    if (!(await canAnswer(page, 'conditional'))) {
      expect(await canAnswer(page, 'optional')).toBe(true);
      test.skip(true, 'The virtual authenticator does not answer a conditional request');
    }

    await page.goto('/login');
    await expect(page).toHaveURL(new RegExp(`/user/${credentials.username}$`), { timeout: 30_000 });
    await context.close();
  });

  test('a two-step account adds with a backup code and signs in with the passkey alone', async ({ browser, adminPage }) => {
    const { context, page, credentials } = await invitePasskeyUser(browser, adminPage.context(), 'totp');
    const authenticator = await withVirtualAuthenticator(page);
    await page.goto('/me?tab=security');
    await page.getByRole('button', { name: TEXT.twoFactorEnable }).click();
    const setup = page.getByRole('dialog');
    await setup.locator('input[type="password"]').fill(PASSWORD);
    await setup.getByRole('button', { name: TEXT.twoFactorEnable }).click();
    const secret = (await setup.locator('code').innerText()).replace(/\s/g, '');
    await setup.locator('input[inputmode="numeric"]').fill(await generate({ secret, period: 30, digits: 6, algorithm: 'sha1' }));
    await setup.getByRole('button', { name: TEXT.twoFactorConfirm }).click();
    const backupCode = await setup.locator('li').first().innerText();
    await setup.getByRole('button', { name: TEXT.twoFactorSaved }).click();

    await openSecurity(page);
    await addPasskey(page, 'Two-step key', { backupCode });

    await signOutHoldingPresence(page, authenticator);
    await signInWithPasskey(page, authenticator, credentials.username);
    await context.close();
  });

  test('resumes an editor for its own account only, by passkey or from another tab', async ({ browser, adminPage }) => {
    const owner = await invitePasskeyUser(browser, adminPage.context(), 'editor');
    const other = await invitePasskeyUser(browser, adminPage.context(), 'other');

    const otherAuthenticator = await withVirtualAuthenticator(other.page);
    await openSecurity(other.page);
    await addPasskey(other.page, 'Other key');
    const { credentials: otherKeys } = await otherAuthenticator.cdp.send('WebAuthn.getCredentials', { authenticatorId: otherAuthenticator.id });
    await other.context.close();

    const ownAuthenticator = await withVirtualAuthenticator(owner.page);
    await openSecurity(owner.page);
    await addPasskey(owner.page, 'Own key');
    // A second authenticator holds the other account's key; only the one with presence on answers.
    const second = await withVirtualAuthenticator(owner.page, { cdp: ownAuthenticator.cdp, transport: 'usb', presence: false });
    await second.cdp.send('WebAuthn.addCredential', { authenticatorId: second.id, credential: otherKeys[0] });

    const pageId = await createPageViaApi(owner.context, { path: `/e2e/passkey/${RUN}`, body: 'start' });
    const editor = new EditorPage(owner.page);
    await editor.openSharedPage(pageId);
    await editor.appendText(' typed-before-expiry');

    const expireSession = () =>
      owner.page.evaluate(() => {
        window.localStorage.removeItem('accessToken');
        window.localStorage.removeItem('refreshToken');
        window.dispatchEvent(new CustomEvent('auth:session-expired'));
      });
    const dialog = owner.page.getByRole('dialog').filter({ hasText: TEXT.sessionExpired });

    await ownAuthenticator.presence(false);
    await expireSession();
    await pressSignIn(dialog, second);
    await expect(dialog.getByText(TEXT.otherAccount)).toBeVisible();

    await second.presence(false);
    await pressSignIn(dialog, ownAuthenticator);
    await expect(dialog).toBeHidden();
    await editor.waitForText('typed-before-expiry');

    await ownAuthenticator.presence(false);
    await expireSession();
    const newTab = owner.context.waitForEvent('page');
    await dialog.getByRole('link', { name: TEXT.otherTab }).click();
    const tab = await newTab;
    await loginViaUI(tab, owner.credentials);
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await editor.waitForText('typed-before-expiry');
    await editor.clickSave();
    await expect.poll(() => getPageBody(owner.context, pageId)).toContain('typed-before-expiry');
    await owner.context.close();
  });

  test('returns from the passkey sign-in to the OAuth consent with the same state and callback', async ({ browser, adminPage }) => {
    const { context, page } = await invitePasskeyUser(browser, adminPage.context(), 'oauth');
    const authenticator = await withVirtualAuthenticator(page);
    await openSecurity(page);
    await addPasskey(page, 'OAuth key');
    await signOutHoldingPresence(page, authenticator);

    const callback = 'http://127.0.0.1:51234/callback';
    await page.route(
      (url) => url.href.startsWith(callback),
      (route) => route.fulfill({ status: 200, body: 'ok' }),
    );
    await page.goto(
      `/oauth/authorize?${new URLSearchParams({
        client_id: 'crowi-cli',
        redirect_uri: callback,
        scope: 'pages:read',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        state: 'passkey',
      })}`,
    );
    await expect(page).toHaveURL(/\/login\?continue=/);
    await pressSignIn(page, authenticator);
    await expect(page).toHaveURL(/\/oauth\/authorize\?/, { timeout: 30_000 });
    const arrived = page.waitForURL((url) => url.href.startsWith(callback));
    await page.getByRole('button', { name: /^(Authorize|許可する)$/ }).click();
    await arrived;
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ code: expect.any(String), state: 'passkey', iss: E2E_WEB_URL });
    await context.close();
  });

  test('keeps the card usable with long names, ten keys, both languages, narrow widths and the keyboard', async ({ browser, adminPage }) => {
    const { context, page, credentials } = await invitePasskeyUser(browser, adminPage.context(), 'layout');
    const longName = `${'W'.repeat(60)}${'🔑'.repeat(10)}`;
    const items = Array.from({ length: 10 }, (_, i) => ({
      id: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
      name: i === 0 ? longName : `Key ${i}`,
      rpId: i === 1 ? `${'host-'.repeat(12)}example.com` : 'localhost',
      usableHere: i !== 1,
      createdAt: new Date(Date.UTC(2026, 0, 10 - i)).toISOString(),
      lastUsedAt: i % 2 === 0 ? null : new Date(Date.UTC(2026, 1, i)).toISOString(),
    }));
    await page.route(`${E2E_API_URL}/api/me/passkeys`, (route) =>
      fulfillJson(route, {
        capability: { available: true, rpId: 'localhost', origin: E2E_WEB_URL },
        passkeys: items,
        hasPassword: true,
        totpEnabled: false,
      }),
    );

    const fits = async () => {
      const overflow = await page.evaluate(() => {
        const root = document.documentElement;
        const rows = [...document.querySelectorAll('li, [data-slot="card"]')];
        return { page: root.scrollWidth - root.clientWidth, rows: rows.filter((el) => el.scrollWidth > el.clientWidth + 1).length };
      });
      expect(overflow).toEqual({ page: 0, rows: 0 });
    };

    for (const lang of ['ja', 'en']) {
      const saved = await fetch(`${E2E_API_URL}/api/me`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${await accessTokenFromContext(context)}`, 'content-type': 'application/json' },
        body: JSON.stringify({ userForm: { name: credentials.name, email: credentials.email, lang } }),
      });
      expect(saved.ok).toBe(true);
      for (const [width, colorScheme] of [
        [1280, 'light'],
        [640, 'dark'],
        [320, 'light'],
        [320, 'dark'],
      ] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme });
        await page.goto('/me?tab=security');
        await expect(page.locator('html')).toHaveAttribute('lang', lang);
        await expect(passkeyCard(page).getByRole('listitem')).toHaveCount(10);
        await expect(passkeyCard(page).getByText(longName)).toBeVisible();
        await fits();
      }
    }

    // Keyboard: the dialog opens from the focused button and focus comes back to it.
    const rename = passkeyCard(page).getByRole('button', { name: TEXT.renameNamed('Key 3') });
    await rename.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog').getByLabel(TEXT.nameLabel)).toBeFocused();
    await fits();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(rename).toBeFocused();
    await context.close();
  });
});
