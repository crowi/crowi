import { expect, test } from '../src/fixtures';

/** Real layout is what these cover: jsdom has no box sizes, so unit tests cannot see either defect. */
test('the crop circle covers the picture, and the picture controls fit a 320px screen', async ({ userAPage: page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/me');

  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 800;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.fillStyle = '#336699';
    ctx.fillRect(0, 0, 800, 800);
    return canvas.toDataURL('image/png');
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: 'square.png',
    mimeType: 'image/png',
    buffer: Buffer.from(dataUrl.split(',')[1], 'base64'),
  });

  const dialog = page.getByRole('dialog');
  const cropArea = dialog.getByTestId('cropper');
  await expect(cropArea).toBeVisible();
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const ratio = await cropArea.evaluate((el) => {
    const image = el.parentElement?.querySelector('img');
    if (!image) throw new Error('no image next to the crop area');
    return el.getBoundingClientRect().height / image.getBoundingClientRect().height;
  });
  expect(ratio).toBeCloseTo(1, 2);

  await dialog.getByRole('button', { name: /^(Set image|この内容で設定)$/ }).click();
  await expect(dialog).toBeHidden();

  const deleteButton = page.getByRole('button', { name: /^(Delete|削除)$/ });
  try {
    await expect(deleteButton).toBeVisible();
    const overflow = await deleteButton.evaluate((el) => {
      const card = el.closest('[data-slot="card-content"]');
      if (!card) throw new Error('no card around the picture controls');
      const inner = card.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(card).paddingRight);
      return el.getBoundingClientRect().right - inner;
    });
    expect(overflow).toBeLessThanOrEqual(0.5);
  } finally {
    // user-a is shared with the other specs.
    page.once('dialog', (confirm) => confirm.accept());
    const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE' && response.ok());
    await deleteButton.click();
    await deleted;
  }
});
