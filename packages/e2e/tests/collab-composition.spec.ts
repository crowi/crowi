import type { Page } from '@playwright/test';
import { createPageViaApi, getPageBody } from '../src/api';
import { expect, test } from '../src/fixtures';
import { EditorPage } from '../src/pages/editor-page';

const BODY = '共同編集の段落です。後ろの文。';
const COMPOSE_AT = BODY.indexOf('後ろ');

/** The document text shown by the first editor pane, without the remote carets' name labels. */
async function editorText(page: Page): Promise<string> {
  return page
    .locator('.cm-content')
    .first()
    .evaluate((content) => {
      const copy = content.cloneNode(true) as HTMLElement;
      for (const caret of copy.querySelectorAll('.cm-ySelectionCaret')) caret.remove();
      return Array.from(copy.querySelectorAll('.cm-line'), (line) => line.textContent).join('\n');
    });
}

async function placeCaret(page: Page, offset: number): Promise<void> {
  await page.locator('.cm-content').first().click();
  await page.keyboard.press('Home');
  for (let i = 0; i < offset; i++) await page.keyboard.press('ArrowRight');
}

/**
 * Marks the page once a WebSocket message holding `needle` has been handled. The listener is added as the socket is
 * built, ahead of the app's, so by the time a later task can read the mark the app has handled the same message.
 */
function markMessage(needle: string): void {
  window.WebSocket = class extends window.WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('message', (event) => {
        if (event.data instanceof ArrayBuffer && new TextDecoder().decode(event.data).includes(needle)) document.documentElement.dataset.peerMessage = 'seen';
      });
    }
  };
}

// Both offsets are strictly inside the line: the browser keeps the whole line in one text node, the one being composed.
for (const { name, at } of [
  { name: 'before', at: 2 },
  { name: 'after', at: BODY.indexOf('文') },
]) {
  test(`a remote insertion ${name} an input-method composition keeps both texts intact`, async ({ userAPage, userBPage }) => {
    const pageId = await createPageViaApi(userAPage.context(), { path: `/e2e/collab/composition-${name}-${Date.now()}`, body: BODY });
    await userAPage.addInitScript(markMessage, '[peer]');
    await Promise.all([new EditorPage(userAPage).openSharedPage(pageId), new EditorPage(userBPage).openSharedPage(pageId)]);
    await expect.poll(() => editorText(userAPage)).toBe(BODY);

    const ime = await userAPage.context().newCDPSession(userAPage);
    const compose = (text: string) => ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    const withComposed = (composed: string) => BODY.slice(0, COMPOSE_AT) + composed + BODY.slice(COMPOSE_AT);

    await placeCaret(userAPage, COMPOSE_AT);
    await compose('か');
    await expect.poll(() => editorText(userBPage)).toBe(withComposed('か'));

    await placeCaret(userBPage, at > COMPOSE_AT ? at + 1 : at);
    await userBPage.keyboard.insertText('[peer]');
    await userAPage.waitForFunction(() => document.documentElement.dataset.peerMessage === 'seen');
    // The change has reached this page and is held while the composition is active.
    expect(await editorText(userAPage)).toBe(withComposed('か'));

    await compose('かさ');
    await compose('かさた');
    await ime.send('Input.insertText', { text: 'かさた' });

    const composed = withComposed('かさた');
    const insertAt = at > COMPOSE_AT ? at + 'かさた'.length : at;
    const expected = `${composed.slice(0, insertAt)}[peer]${composed.slice(insertAt)}`;
    await expect.poll(() => editorText(userAPage)).toBe(expected);
    await expect.poll(() => editorText(userBPage)).toBe(expected);

    await new EditorPage(userAPage).clickSave();
    await expect.poll(() => getPageBody(userBPage.context(), pageId), { timeout: 15_000 }).toBe(expected);
  });
}
