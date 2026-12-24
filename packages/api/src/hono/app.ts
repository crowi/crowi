import { OpenAPIHono, type RouteConfig, type RouteConfigToTypedResponse, type RouteHandler, type RouteHook } from '@hono/zod-openapi';
import type { Hono } from 'hono';

import { createJwtAdminRequired } from './middleware/admin';
import type { AstNegotiationVariables } from './middleware/ast-negotiation';
import { type HonoAuthVariables, createJwtAuth } from './middleware/auth';
import { createCors } from './middleware/cors';
import { defaultHook } from './middleware/default-hook';
import { honoOnError } from './middleware/error-handler';

/**
 * Variables exposed on Hono `Context` after the auth middleware has run.
 *
 * Kept in lock-step with `HonoAuthVariables` (middleware/auth.ts) — the
 * auth middleware sets `user` / `authScopes` / `authContext`, so the
 * binding must expose all three to every `register*Routes` handler and
 * the `requireScope` middleware. `AstNegotiationVariables` (RFC-0023)
 * adds the app-wide `astVersion` set by `createAstNegotiation`.
 */
export interface CrowiHonoBindings {
  Variables: HonoAuthVariables & AstNegotiationVariables;
}

type OpenApiApp = OpenAPIHono<CrowiHonoBindings>;

/**
 * What a validation hook may return, as `OpenAPIHono#openapi` declares it: when
 * every status of the route has a content schema, only a response from the
 * contract. The exported `RouteHook` accepts any `Response` instead.
 */
type HookResult<R extends RouteConfig> =
  | RouteConfigToTypedResponse<R>
  | (R extends { responses: { [statusCode: number]: { content: { [mediaType: string]: unknown } } } } ? never : Response)
  | undefined;

type ValidationHook<R extends RouteConfig> = (...args: Parameters<RouteHook<R, CrowiHonoBindings>>) => HookResult<R> | Promise<HookResult<R>>;

/**
 * The app as `register*Routes` sees it. `OpenAPIHono#openapi` returns a type
 * that accumulates every route registered so far, so each further call in a
 * chain re-instantiates all of them, and type-checking the api took several
 * more GiB. Nothing reads the accumulated type (the typed client is built from
 * the contracts in `@crowi/api-contract`), so `openapi` returns this type
 * unchanged. It extends `Hono`, not `OpenAPIHono`: declaring it as a variant of
 * `OpenAPIHono` makes the compiler compare the two structurally, which is
 * slower than what it saves.
 */
export interface CrowiRouteApp extends Hono<CrowiHonoBindings> {
  openapi<R extends RouteConfig>(route: R, handler: RouteHandler<R, CrowiHonoBindings>, hook?: ValidationHook<R>): CrowiRouteApp;
  openAPIRegistry: OpenApiApp['openAPIRegistry'];
  getOpenAPIDocument: OpenApiApp['getOpenAPIDocument'];
  getOpenAPI31Document: OpenApiApp['getOpenAPI31Document'];
  doc31: OpenApiApp['doc31'];
}

export const createHonoApp = (): CrowiRouteApp => {
  const app = new OpenAPIHono<CrowiHonoBindings>({ defaultHook });
  app.onError(honoOnError);
  return app as unknown as CrowiRouteApp;
};

export { createCors, createJwtAuth, createJwtAdminRequired, defaultHook, honoOnError };
