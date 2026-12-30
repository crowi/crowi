import { addAttachmentRoute, putAttachmentUploadRoute, uploadAttachmentRoute } from '@crowi/api-contract';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { except } from 'hono/combine';

import type { CrowiRouteApp } from '../app';

/**
 * Twice the 16 MiB a MongoDB document can hold, so nothing that could be saved is refused: a page body is the
 * largest thing sent as JSON, and a client that writes Japanese as `\uXXXX` doubles its size. An HTML artifact
 * (at most 10 MiB) fits the same way.
 */
export const REQUEST_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

/** For routes reachable before signing in, whose bodies are a few credentials, tokens and URLs. */
export const SIGN_IN_BODY_LIMIT_BYTES = 64 * 1024;

const SIGN_IN_PATHS = ['/auth/*', '/oauth/*', '/installer/*', '/invite/*'];

/** These apply `CROWI_UPLOAD_MAX_BYTES`, which an operator may set above the limit here. */
const UPLOAD_PATHS = [addAttachmentRoute, uploadAttachmentRoute, putAttachmentUploadRoute].map((route) => route.getRoutingPath());

const refuse = (c: Context, maxSize: number): Response =>
  c.json({ error: { code: 'REQUEST_TOO_LARGE', message: `Request body exceeds the ${maxSize}-byte limit` } }, 413);

/** Passes `body` through one chunk at a time, only as it is read, and fails the read that takes it past `maxSize`. */
const capStream = (body: ReadableStream<Uint8Array>, maxSize: number, onExceeded: () => void): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  let size = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        size += value.byteLength;
        if (size > maxSize) {
          onExceeded();
          controller.error(new Error('Request body exceeds the size limit'));
          return;
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    // The default of 1 would read a chunk before anything asks for the body.
    { highWaterMark: 0 },
  );
};

/**
 * Hono's `bodyLimit` reads a body sent without a length to its end before calling `next()`, which here would be before
 * the caller is authenticated. This one counts such a body while the handler reads it.
 */
const limitWhileReading =
  (maxSize: number): MiddlewareHandler =>
  async (c, next) => {
    const { body, headers } = c.req.raw;
    if (!body) return next();
    const declared = headers.has('transfer-encoding') ? null : headers.get('content-length');
    if (declared !== null) return Number.parseInt(declared, 10) > maxSize ? refuse(c, maxSize) : next();

    let exceeded = false;
    const capped = capStream(body, maxSize, () => {
      exceeded = true;
    });
    c.req.raw = new Request(c.req.raw, { body: capped, duplex: 'half' });
    await next();
    // Whatever the handler made of the failed read, the reason is the size.
    if (exceeded) c.res = refuse(c, maxSize);
  };

/** Keeps an oversized body out of memory, whichever handler or validator would read it. */
export const installBodyLimits = (app: CrowiRouteApp): void => {
  const signInLimit = bodyLimit({ maxSize: SIGN_IN_BODY_LIMIT_BYTES, onError: (c) => refuse(c, SIGN_IN_BODY_LIMIT_BYTES) });
  for (const path of SIGN_IN_PATHS) app.use(path, signInLimit);
  app.use('*', except(UPLOAD_PATHS, limitWhileReading(REQUEST_BODY_LIMIT_BYTES)));
};
