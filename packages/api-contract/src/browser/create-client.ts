import { hc } from 'hono/client';
import type { CrowiApiClient, createClient as createRootClient } from '../client';

// The body of the root `createClient`, with the client type imported as a type
// only so the route chains behind it are not loaded.
export const createClient = (...[baseUrl, options = {}]: Parameters<typeof createRootClient>): CrowiApiClient =>
  hc(baseUrl, { headers: options.headers, fetch: options.fetch }) as unknown as CrowiApiClient;
