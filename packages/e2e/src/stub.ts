import type { Route } from '@playwright/test';
import { E2E_WEB_URL } from './config';

/** Answer an API request from the browser in the server's place, as the web origin is allowed to read it. */
export async function fulfillJson(route: Route, body: unknown): Promise<void> {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': E2E_WEB_URL, 'access-control-allow-credentials': 'true' },
    body: JSON.stringify(body),
  });
}
