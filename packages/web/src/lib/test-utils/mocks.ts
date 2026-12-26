/**
 * Shared mock factories for web unit tests.
 *
 * Design notes:
 * - `vi.mock(path, factory)` declarations must remain in each test file
 *   (Vitest hoists them; they cannot be generated dynamically).  The
 *   functions here produce the *module-shape object* that each factory
 *   returns, so shape stays consistent across test files without the
 *   vi.fn() stubs leaking.
 * - vi.fn() stubs that tests must control (mockReturnValue in beforeEach)
 *   are still created with vi.hoisted() inside each test file.  The
 *   factories below just enforce the uniform module shape.
 */

import { type ComponentProps, createElement } from 'react';
import type { Mock } from 'vitest';

// ---------------------------------------------------------------------------
// next/navigation
// ---------------------------------------------------------------------------

/**
 * Uniform module shape for `vi.mock('next/navigation', ...)`.
 *
 * Before this factory, page-header.test.tsx only stubbed `push`, while
 * edit-page-client.test.tsx and session-reauth-context.test.tsx also
 * provided `replace` and `back`.  All call sites now use this function
 * so the shape is consistent.
 *
 * Usage (each test file keeps its own vi.mock declaration):
 *
 *   const { push, replace, back } = vi.hoisted(() => ({
 *     push: vi.fn(), replace: vi.fn(), back: vi.fn(),
 *   }));
 *   vi.mock('next/navigation', () =>
 *     nextNavigationMockModule({ push, replace, back }),
 *   );
 */
export function nextNavigationMockModule(fns: { push: Mock; replace?: Mock; back?: Mock; searchParamsGet?: Mock; searchParamsGetAll?: Mock }) {
  return {
    useRouter: () => ({
      push: fns.push,
      replace: fns.replace ?? (() => {}),
      back: fns.back ?? (() => {}),
    }),
    ...(fns.searchParamsGet !== undefined
      ? {
          useSearchParams: () => ({
            get: fns.searchParamsGet,
            // Without an explicit `searchParamsGetAll`, `getAll` mirrors `get`: one element when a value exists, none otherwise.
            getAll:
              fns.searchParamsGetAll ??
              ((key: string) => {
                const value = fns.searchParamsGet?.(key);
                return value == null ? [] : [value];
              }),
          }),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// next/link
// ---------------------------------------------------------------------------

/**
 * Module shape for `vi.mock('next/link', ...)`: a plain anchor, so a test can
 * read `href` off a row without the App Router runtime behind it.
 *
 * Usage (each test file keeps its own vi.mock declaration):
 *
 *   vi.mock('next/link', () => nextLinkMockModule());
 */
export function nextLinkMockModule() {
  return {
    default: ({ href, children, ...rest }: ComponentProps<'a'>) => createElement('a', { href, ...rest }, children),
  };
}

// ---------------------------------------------------------------------------
// @/lib/use-auth
// ---------------------------------------------------------------------------

/**
 * Module shape for `vi.mock('@/lib/use-auth', ...)`.
 *
 * Pass the vi.fn() stub created with vi.hoisted() so tests can call
 * `useAuth.mockReturnValue(...)` in beforeEach.
 *
 * Usage:
 *   const { useAuth } = vi.hoisted(() => ({ useAuth: vi.fn() }));
 *   vi.mock('@/lib/use-auth', () => useAuthMockModule(useAuth));
 */
export function useAuthMockModule(useAuthFn: Mock) {
  return { useAuth: useAuthFn };
}

// ---------------------------------------------------------------------------
// window.matchMedia
// ---------------------------------------------------------------------------

/**
 * Build a `window.matchMedia` implementation whose `matches` is decided by
 * `isMatch`.
 *
 * The global jsdom stub in `vitest.setup.ts` reports "no match" for every
 * query; a test that needs a specific query to match spies over it with
 * this instead of hand-rolling the `MediaQueryList` literal:
 *
 *   vi.spyOn(window, 'matchMedia').mockImplementation(
 *     matchMediaImpl((query) => query === WIDE_VIEWPORT_QUERY),
 *   );
 *
 * (The `vi.spyOn` itself stays in the test file so this module keeps its
 * vitest import type-only.)
 *
 * `matches` is a getter, not a value fixed when the list is built:
 * `useMediaQuery` caches one `MediaQueryList` per query in a ref and
 * re-reads `.matches` off that same object, so a test that flips what
 * `isMatch` answers (to play a viewport resize) would otherwise keep
 * getting the reply from the first call forever.
 */
export function matchMediaImpl(isMatch: (query: string) => boolean): (query: string) => MediaQueryList {
  return (query: string) =>
    ({
      get matches() {
        return isMatch(query);
      },
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}

// ---------------------------------------------------------------------------
// @/components/ui/avatar
// ---------------------------------------------------------------------------

/**
 * Module shape for `vi.mock('@/components/ui/avatar', ...)`, overriding only
 * `AvatarImage` with a synchronous passthrough.
 *
 * Radix's AvatarImage defers rendering the <img> until a real image-load
 * event fires (via an internal `new Image()`), which jsdom's default
 * resource-loading-disabled config never resolves — irrelevant to tests that
 * only care about the computed `src`. The passthrough mirrors Radix's own
 * "no src -> render nothing" fallback (a falsy `src` resolves straight to
 * loading status `error`, never `loaded`).
 *
 * Usage (the vi.mock declaration itself stays in each test file — Vitest
 * hoists it):
 *
 *   vi.mock('@/components/ui/avatar', async (importOriginal) =>
 *     avatarImageMockModule(await importOriginal<typeof import('@/components/ui/avatar')>()),
 *   );
 */
export function avatarImageMockModule(actual: typeof import('@/components/ui/avatar')) {
  return {
    ...actual,
    AvatarImage: (props: ComponentProps<'img'>) => (props.src ? createElement('img', props) : null),
  };
}

// ---------------------------------------------------------------------------
// API response helper
// ---------------------------------------------------------------------------

/**
 * Build a `Response`-shaped object matching what `apiClient` (a
 * `createClient` typed client) returns.
 *
 * This replaces the local `makeResponse` / `tokenOkResponse` / `okResponse` /
 * `errorResponse` helpers that appeared identically in:
 *   - inline-attachment-link.test.tsx
 *   - CollaborativeMarkdownEditor.test.tsx
 *   - use-drafts.test.ts
 *   - use-notifications-socket.test.tsx
 *   - use-yjs-token.test.ts
 *   - use-attachments.test.ts
 *   - use-presence.test.ts
 *
 * Usage:
 *   metaGet.mockResolvedValue(makeApiResponse(200, makeMeta()));
 *   getYjsToken.mockResolvedValue(makeApiResponse(200, token));
 */
export function makeApiResponse<T>(status: number, body: T): { ok: boolean; status: number; json: () => Promise<T> } {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

// ---------------------------------------------------------------------------
// access token
// ---------------------------------------------------------------------------

/**
 * A fake access-token JWT (header.payload.sig) carrying a `userId` claim, the
 * shape the api issues (util/jwt.ts). `iat` varies the string so a same-user
 * refresh produces a DIFFERENT token with the SAME userId.
 */
export const mkAccessToken = (userId: string, iat = 1): string => mkToken(userId, 'access', iat);

export function mkToken(userId: string, type: 'access' | 'refresh' = 'access', iat = 1, claims: Record<string, unknown> = {}): string {
  const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ userId, type, iat, ...claims })}.sig`;
}
