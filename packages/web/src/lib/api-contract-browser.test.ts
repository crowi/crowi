// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants';
import { beforeAll, describe, expect, it } from 'vitest';

import nextConfig from '../../next.config';

/**
 * The web app loads `@crowi/api-contract/browser` in place of the root entry
 * (see next.config.ts) while type-checking and tests use the root, so the two
 * have to behave the same.
 */

type Root = typeof import('@crowi/api-contract');

let browser: Root;
let root: Root;

beforeAll(async () => {
  // zod is one instance for both builds, and the real OpenAPI extension skips
  // itself when `.openapi` already exists. Remove the browser stand-in before
  // loading the root entry, or the root schemas would be built on it too.
  // The path is the zod that api-contract resolves; web does not depend on zod.
  const { z } = await import('../../../api-contract/node_modules/zod/index.js');
  const proto = z.ZodType.prototype as unknown as { openapi?: unknown };

  browser = (await import('@crowi/api-contract/browser')) as Root;
  const standIn = proto.openapi;
  expect(standIn).toBeTypeOf('function');
  delete proto.openapi;

  root = await import('@crowi/api-contract');
  expect(proto.openapi).toBeTypeOf('function');
  expect(proto.openapi).not.toBe(standIn);
});

type Schema = { safeParse: (input: unknown) => { success: boolean; data?: unknown; error?: { issues: unknown[] } } };

const isSchema = (value: unknown): value is Schema => typeof value === 'object' && value !== null && typeof (value as Partial<Schema>).safeParse === 'function';

const isPlainData = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (value instanceof RegExp || value instanceof Set || value instanceof Map) return true;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every(isPlainData);
};

// One object carrying the field names the contracts use most, so that defaults
// and transforms run instead of every object schema stopping at "required".
const filledObject = {
  _id: '507f1f77bcf86cd799439011',
  id: '507f1f77bcf86cd799439011',
  page: '2',
  limit: '5',
  offset: '0',
  q: ' keyword ',
  path: '/a/b',
  name: ' Name ',
  username: 'alice',
  email: 'Alice@Example.com',
  password: 'password-1234',
  title: 'title',
  body: '# body',
  lang: 'ja',
  theme: 'system',
  createdAt: '2026-01-02T03:04:05.000Z',
};

const INPUTS: unknown[] = [
  undefined,
  null,
  true,
  false,
  0,
  1,
  -1,
  1.5,
  1e12,
  '',
  '   ',
  'a',
  '1',
  '100000',
  'true',
  'false',
  'ja',
  '/a/b/',
  'alice@example.com',
  '2026-01-02T03:04:05.000Z',
  '507f1f77bcf86cd799439011',
  'x'.repeat(5000),
  [],
  ['a'],
  [1, 2],
  {},
  { unknown: 1 },
  filledObject,
  Object.fromEntries(Object.keys(filledObject).map((key) => [key, 7])),
];

const parse = (schema: Schema, input: unknown) => {
  try {
    const result = schema.safeParse(input);
    return result.success ? { data: result.data } : { issues: result.error?.issues };
  } catch (error) {
    return { threw: String(error) };
  }
};

describe('@crowi/api-contract/browser', () => {
  it('exports the same names as the root entry', () => {
    expect(Object.keys(browser).sort()).toEqual(Object.keys(root).sort());
  });

  it('gives the same result, issues and error messages as the root schemas', () => {
    const names = Object.keys(root).filter((name) => isSchema(root[name as keyof Root]));
    expect(names.length).toBeGreaterThan(0);

    const mismatched = names.filter((name) => {
      const rootSchema = root[name as keyof Root] as unknown as Schema;
      const browserSchema = browser[name as keyof Root] as unknown as Schema;
      return INPUTS.some((input) => {
        try {
          expect(parse(browserSchema, input)).toStrictEqual(parse(rootSchema, input));
          return false;
        } catch {
          return true;
        }
      });
    });

    expect(mismatched).toEqual([]);
  });

  it('keeps zod error messages, not the locale-less fallback', () => {
    const result = browser.UsernameSchema.safeParse(1);
    expect(result.error?.issues[0]?.message).toBe('Invalid input: expected string, received number');
  });

  it('has the same constants as the root entry', () => {
    const names = Object.keys(root).filter((name) => {
      const value = root[name as keyof Root];
      return typeof value !== 'function' && !isSchema(value) && isPlainData(value);
    });
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(browser[name as keyof Root], name).toStrictEqual(root[name as keyof Root]);
    }
  });

  it('imports nothing from @hono/zod-openapi', () => {
    const dir = path.resolve(__dirname, '../../../api-contract/dist/browser');
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.mjs'));
    expect(files).toContain('index.mjs');
    expect(files.filter((file) => readFileSync(path.join(dir, file), 'utf8').includes('@hono/zod-openapi'))).toEqual([]);
  });

  it('sends the same requests as the root createClient', async () => {
    const send = async (createClient: Root['createClient']) => {
      const requests: { url: string; method?: string; headers: [string, string][]; body: unknown }[] = [];
      const client = createClient('https://api.test.example/api', {
        headers: { Authorization: 'Bearer token' },
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push({ url: String(input), method: init?.method, headers: [...new Headers(init?.headers)], body: init?.body });
          return new Response('{}');
        }) as typeof fetch,
      });
      await client.admin.users.$get({ query: { q: 'a b&c', page: '2' } });
      await client.admin.users[':id'].$patch({ param: { id: 'a b' }, json: { name: 'Name' } });
      await client.admin.users[':id'].admin.$delete({ param: { id: '1' } });
      return requests;
    };

    const expected = await send(root.createClient);
    expect(expected).toHaveLength(3);
    expect(await send(browser.createClient)).toStrictEqual(expected);
  });
});

describe('next.config turbopack alias', () => {
  it.each([PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD] as const)('loads the browser build in %s', (phase) => {
    expect(nextConfig(phase).turbopack?.resolveAlias).toEqual({ '@crowi/api-contract': '@crowi/api-contract/browser' });
  });
});
