import * as z from 'zod';

// Stands in for `@hono/zod-openapi` in the browser build, which reads no OpenAPI
// metadata. Importing the real package would keep every zod locale, because it
// passes the whole `z` namespace around.

// `.openapi()` only attaches metadata, so returning the schema keeps validation
// identical. `??=` leaves the real extension in place when it loaded first.
const proto = z.ZodType.prototype as unknown as { openapi?: unknown };
proto.openapi ??= function (this: unknown) {
  return this;
};

export { z };
export const createRoute = <T>(route: T): T => route;
