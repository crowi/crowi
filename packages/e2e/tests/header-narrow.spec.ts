import { accessTokenFromContext } from '../src/api';
import { E2E_API_URL } from '../src/config';
import { expect, test } from '../src/fixtures';

test('a long site title is cut instead of pushing the header controls off a phone screen', async ({ adminPage, userAPage }) => {
  const token = await accessTokenFromContext(adminPage.context());
  const appSettings = async (init?: RequestInit) => {
    const response = await fetch(`${E2E_API_URL}/api/admin/app`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.json();
  };
  const setTitle = (title: string) => appSettings({ method: 'PUT', body: JSON.stringify({ app: { title } }) });
  const { app } = (await appSettings()) as { app: { title: string } };
  const title = 'The Engineering Knowledge Base of Example';

  await setTitle(title);
  try {
    for (const width of [320, 390]) {
      await userAPage.setViewportSize({ width, height: 700 });
      await userAPage.goto('/');
      await expect(userAPage.getByRole('link', { name: title }).first()).toBeVisible();
      const controls = userAPage.locator('header').first().locator('button:visible');
      await expect(controls).toHaveCount(5);
      // The user menu is an empty button, only its padding wide, until the profile has loaded.
      await expect(async () => {
        for (const box of await controls.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()))) {
          expect(box.right).toBeLessThanOrEqual(width);
          expect(box.width).toBeGreaterThanOrEqual(32);
        }
      }).toPass({ timeout: 5_000 });
    }
  } finally {
    // The API refuses an empty title, so an unset one goes back to the product name.
    await setTitle(app.title || 'Crowi');
  }
});
