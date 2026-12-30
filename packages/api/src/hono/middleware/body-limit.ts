import { addAttachmentRoute, putAttachmentUploadRoute, uploadAttachmentRoute, uploadPictureRoute } from '@crowi/api-contract';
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

/** These apply `CROWI_UPLOAD_MAX_BYTES` or their own file size check. */
const UPLOAD_PATHS = [addAttachmentRoute, uploadAttachmentRoute, putAttachmentUploadRoute, uploadPictureRoute].map((route) => route.getRoutingPath());

const limitTo = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: (c: Context) => c.json({ error: { code: 'REQUEST_TOO_LARGE', message: `Request body exceeds the ${maxSize}-byte limit` } }, 413),
  });

/** Refuses an oversized body before any handler or validator reads it into memory. */
export const installBodyLimits = (app: CrowiRouteApp): void => {
  const signInLimit = limitTo(SIGN_IN_BODY_LIMIT_BYTES);
  for (const path of SIGN_IN_PATHS) app.use(path, signInLimit);
  app.use('*', except(UPLOAD_PATHS, limitTo(REQUEST_BODY_LIMIT_BYTES)));
};
