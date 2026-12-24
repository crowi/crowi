/**
 * RFC-0006 Phase 4 Batch 2 — `me` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/me.ts`. Eight endpoints,
 * all behind `createJwtAuth(crowi)` applied broadly to `/me/*`:
 *
 *   GET    /me                       — profile
 *   PUT    /me                       — update profile
 *   POST   /me/picture               — upload picture (Hono-native multipart)
 *   DELETE /me/picture               — clear picture
 *   PUT    /me/password              — change password
 *   GET    /me/recently-viewed-pages — recently-viewed pages (capped at 5)
 *   GET    /me/roles                 — the caller's own active Role memberships
 *
 * Personal access token management (RFC-0010, replacing the legacy
 * `GET/POST /me/apiToken`) lives in `./access-token.ts`.
 *
 * Wire-format parity is preserved with the ts-rest era. Notable points:
 *
 *  - Picture upload uses `c.req.parseBody()` (no multer). Discovery doc
 *    §5 designated all 3 multipart endpoints as Hono-native; me/picture
 *    is the first to move. The temporary file is written to
 *    `crowi.tmpDir` so the existing `FileUploader` pipeline (streams
 *    from disk) remains unchanged. A `content-length` precheck BEFORE
 *    `parseBody()` is unnecessary — the multipart parser already buffers
 *    the body, and the post-parse `file.size > PROFILE_PICTURE_MAX_BYTES`
 *    check rejects an oversized picture right after.
 *  - Password change preserves the legacy "6-character minimum on
 *    `oldPassword`" guard for backwards compatibility with users who
 *    set their password before the bcrypt migration; new-password
 *    validation lives in the Zod schema.
 *  - `recentlyViewedPages` reads `crowi.lru.get(userId, 6)` (6 entries
 *    to absorb at most one root-portal entry, then truncates to 5).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, createWriteStream, createReadStream, unlink } from 'node:fs';
import path from 'node:path';

import {
  getProfileRoute,
  myRolesRoute,
  recentlyViewedPagesRoute,
  updatePasswordRoute,
  updateProfileRoute,
  updateThemeRoute,
  uploadPictureRoute,
  deletePictureRoute,
} from '@crowi/api-contract';
import type { ForbiddenError } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import { hasLinkedFederatedIdentity } from 'src/auth/auth-provider-linking';
import type Crowi from 'src/crowi';
import { PROFILE_PICTURE_ALLOWED_MIME, PROFILE_PICTURE_MAX_BYTES, resolveEffectiveUploadMime } from 'src/hono/handlers/attachment';
import type { PageDocument } from 'src/models/page';
import type { UserDocument } from 'src/models/user';
import { readEveryoneRole } from 'src/models/role';
import { readOwnRoleNames } from 'src/service/page-access/active-roles';
import { authorizePagesRead } from 'src/service/page-authorization-read';
import FileUploader from 'src/util/file-uploader';
import { versionMatch } from 'src/models/user-authentication-state';
import { reissueSession, unixSeconds } from 'src/service/interactive-auth';
import { mapDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { createMailTokenUtil } from 'src/util/mail-token';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { pageToListRowResponse, populatePageRelationData } from 'src/util/page-response';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';
import { isWebSession } from './federated-auth';

const debug = Debug('crowi:hono:handlers:me');

// Setting a password or moving the email hands out (or recovers) a Web credential, so a PAT / OAuth token
// must never reach either, whatever scopes it holds.
const PASSWORD_WEB_ONLY_BODY: ForbiddenError = {
  error: { code: 'FORBIDDEN', message: 'The password can only be set or changed from a web session.' },
};
const EMAIL_WEB_ONLY_BODY: ForbiddenError = {
  error: { code: 'FORBIDDEN', message: 'The email address can only be changed from a web session.' },
};

// Profile schema declares `image: z.string().nullable()` (Mongoose
// `null | string`), so we forward `user.image` verbatim — no
// `toUserImage` coercion. Only token endpoints, where the schema is
// `z.string().optional()`, need `null → undefined`.
// Normalise a legacy regional `lang` ('en-US' / 'en-GB') to 'en' for the
// response. Rows predating the enum tightening can still hold a legacy value
// until their next save (which the User `pre('validate')` hook coerces), so we
// guard the read boundary too — the typed contract only allows 'en' / 'ja'.
const toResponseLang = (lang: string): 'en' | 'ja' => (lang === 'ja' ? 'ja' : 'en');

// Flags are passed by name, not positionally: they are all booleans, so a
// positional call site could swap two of them and still type-check.
const userToProfileResponse = (user: UserDocument, flags: { hasPassword: boolean; federated: boolean; emailChangePending?: boolean }) => ({
  id: user._id.toString(),
  username: user.username,
  name: user.name,
  email: user.email,
  lang: toResponseLang(user.lang),
  theme: user.theme ?? 'system',
  image: user.image,
  introduction: user.introduction || undefined,
  hasPassword: flags.hasPassword,
  createdAt: user.createdAt.toISOString(),
  federated: flags.federated,
  ...(flags.emailChangePending ? { emailChangePending: true } : {}),
});

const extractMongooseErrors = (err: unknown, fallback: string): string[] => {
  const error = err as { errors?: Record<string, { message: string }> };
  if (error.errors) {
    const messages = Object.values(error.errors).map((e) => e.message);
    if (messages.length > 0) return messages;
  }
  return [fallback];
};

/**
 * Drain a Web `File` (returned by `c.req.parseBody()`) to a temp file on
 * disk. The legacy multer pipeline returns a path + mimetype the rest
 * of `FileUploader` consumes via a `fs.createReadStream`; mirror that
 * shape so the downstream code stays unchanged.
 */
const persistUploadToTmp = async (file: File, tmpDir: string): Promise<{ tmpPath: string; mimetype: string; originalname: string }> => {
  mkdirSync(tmpDir, { recursive: true });
  // 32-hex-char random suffix; collision-resistant for concurrent uploads.
  const randomId = `${Date.now()}-${randomBytes(16).toString('hex')}`;
  const tmpPath = path.join(tmpDir, randomId);

  await new Promise<void>((resolve, reject) => {
    const stream = createWriteStream(tmpPath);
    stream.on('finish', () => resolve());
    stream.on('error', (err) => reject(err));
    Promise.resolve(file.arrayBuffer())
      .then((buf) => {
        stream.end(Buffer.from(buf));
      })
      .catch((err) => {
        stream.destroy(err as Error);
        reject(err);
      });
  });

  return {
    tmpPath,
    // Same fallback `attachment.ts` uses: an undeclared (or explicitly
    // `application/octet-stream`) type is backfilled from the filename, so a
    // client that sends no Content-Type (CLI / curl / MCP) can still set a
    // recognisable picture.
    mimetype: resolveEffectiveUploadMime(file),
    originalname: file.name || randomId,
  };
};

const cleanupTmp = (tmpPath: string): void => {
  unlink(tmpPath, (err) => {
    if (err) debug('Error while deleting tmp file:', err);
  });
};

export const registerMeRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const User = crowi.model('User');
  const Page = crowi.model('Page');

  // Every `/me/*` endpoint requires auth. Install the middleware before
  // `.openapi(...)` so the path matcher sees the route (consistent with
  // Batch 1's per-path approach but applied broadly because every route
  // in this group needs the same guard).
  app.use('/me/*', createJwtAuth(crowi));

  // RFC-0010 — profile scopes. PAT management (`/me/access-tokens`) is
  // web-session only and registered in `./access-token.ts`, so it carries
  // no scope guard here.
  applyScope(app, getProfileRoute, 'profile:read');
  applyScope(app, recentlyViewedPagesRoute, 'profile:read');
  // It returns page rows, so it needs pages:read as well.
  applyScope(app, recentlyViewedPagesRoute, 'pages:read');
  // The same Role memberships `/access/me` serves, so it asks for the same scope.
  applyScope(app, myRolesRoute, 'pages:read');
  applyScope(app, updateProfileRoute, 'profile:write');
  applyScope(app, updateThemeRoute, 'profile:write');
  applyScope(app, uploadPictureRoute, 'profile:write');
  applyScope(app, deletePictureRoute, 'profile:write');
  applyScope(app, updatePasswordRoute, 'profile:write');

  return app
    .openapi(getProfileRoute, async (c) => {
      const user = c.get('user');
      const userWithSecrets = await user.populateSecrets();
      const hasPassword = userWithSecrets.isPasswordSet();
      const federated = await hasLinkedFederatedIdentity(crowi, user._id);
      return c.json(userToProfileResponse(user, { hasPassword, federated }), 200);
    })
    .openapi(updateProfileRoute, async (c) => {
      const user = c.get('user');
      const { name, email, lang } = c.req.valid('json').userForm;

      // Before the allowlist check and the duplicate pre-check, so a token learns nothing about other addresses.
      const emailChangeRequested = email !== user.email;
      if (emailChangeRequested && !isWebSession(c)) return c.json(EMAIL_WEB_ONLY_BODY, 403);

      if (!User.isEmailValid(email)) {
        return c.json(
          {
            status: 'error' as const,
            code: 'EMAIL_NOT_ALLOWED' as const,
            message: "You can't update to that email address",
            errors: ["You can't update to that email address"],
          },
          400,
        );
      }

      // The duplicate pre-check only has a possible "yes" answer when the
      // request is actually trying to move the address: the unique index on
      // `email` guarantees no OTHER row can already hold the caller's own
      // current address, so on a same-email resubmission this query would
      // always hit the caller themselves and fall through. Skipping it there
      // leaves the observable behaviour unchanged (the unique index remains
      // the final defence against a race — see the E11000 mapping below).
      if (emailChangeRequested) {
        const existing = await User.findOne({ email });
        if (existing && !existing._id.equals(user._id)) {
          debug('Email address was duplicated');
          return c.json(
            {
              status: 'error' as const,
              code: 'EMAIL_TAKEN' as const,
              message: 'It can not be changed to that mail address',
              errors: ['It can not be changed to that mail address'],
            },
            400,
          );
        }
      }

      // Unconditional, because the response schema declares `federated` on
      // every 200 — a PUT that only changed name / lang still has to report
      // the account's real state, so this cannot be gated on the email
      // change. It costs nothing on that path: it swaps 1:1 with the
      // duplicate pre-check skipped just above. Resolved by the existing
      // `{userId, provider}` `UserIdentity` index.
      const federated = await hasLinkedFederatedIdentity(crowi, user._id);

      if (emailChangeRequested && federated) {
        // The account's recovery identifier is IdP-verified. Letting the
        // holder of a stolen `profile:write` credential move it to an
        // address they control would hand the federated login away, so
        // the request is refused outright — name / lang below are never
        // reached, and nothing from this request is saved.
        return c.json(
          {
            status: 'error' as const,
            code: 'EMAIL_LOCKED_BY_FEDERATED_IDENTITY' as const,
            message: 'Email address is managed by a linked external account and cannot be changed here',
            errors: ['Email address is managed by a linked external account and cannot be changed here'],
          },
          400,
        );
      }

      try {
        // Email changes are not applied immediately — they require the
        // user to confirm control of the new address via an emailed link.
        // Name / lang apply right away.
        user.name = name;
        user.lang = lang;
        await user.save();

        if (emailChangeRequested) {
          const mailer = crowi.getMailer();
          const baseUrl = crowi.getBaseUrl() || '';
          // Take the next generation BEFORE minting, and bind the link to it.
          // Any link already in flight carries a lower value and stops
          // matching, which is how a user calls off a change they did not
          // want — one an attacker started from a stolen session, or one sent
          // to a mistyped address — by just requesting another.
          //
          // The filter carries the session generation this request was
          // admitted under, so the whole thing is one atomic step: if the
          // session was revoked while the request was in flight (the owner
          // changing their password, an admin reset), nothing is incremented
          // and no link is minted. Without that guard a doomed request — one
          // whose own link could never confirm — would still burn the
          // generation and strand the legitimate pending change.
          const observedAuthVersion = user.authVersion ?? 0;
          const bumped = await User.findOneAndUpdate(
            {
              _id: user._id,
              authVersion: observedAuthVersion === 0 ? { $in: [0, null] } : observedAuthVersion,
            },
            { $inc: { emailChangeGeneration: 1 } },
            { returnDocument: 'after' },
          );
          if (!bumped) {
            // Revoked mid-request. Say plainly that no change is pending
            // rather than mailing a link that could never be confirmed.
            const userWithSecrets = await user.populateSecrets();
            return c.json(userToProfileResponse(user, { hasPassword: userWithSecrets.isPasswordSet(), federated, emailChangePending: false }), 200);
          }
          // Everything is bound to the document the update returned, not to
          // the copy the middleware loaded: a confirmation landing in between
          // would have moved `email`, and binding to the stale value would
          // mail a link that is dead on arrival.
          const { token } = createMailTokenUtil().signMailToken({
            purpose: 'email-change',
            userId: user._id.toString(),
            email,
            // Bind the token to the CURRENT email so it is single-use: once
            // the address changes, a stale token (whose fromEmail no longer
            // matches) is rejected and cannot revert the address later.
            fromEmail: bumped.email,
            // Bind the pending change to the session generation that asked
            // for it, so it cannot outlive that session's revocation.
            authVersion: bumped.authVersion ?? 0,
            emailChangeGeneration: bumped.emailChangeGeneration ?? 1,
          });
          const confirmUrl = `${baseUrl}/confirm-email?token=${token}`;
          // Fire-and-forget: do not block the profile response on SMTP.
          void mailer
            .send({ to: email, htmlTemplate: 'emailChange', lang: user.lang, vars: { ...mailer.brandVars(), confirmUrl, newEmail: email } })
            // Best-effort: the address simply stays unchanged on failure.
            .catch((err) => debug('failed to send email-change confirmation:', err));
        }

        const userWithSecrets = await user.populateSecrets();
        const hasPassword = userWithSecrets.isPasswordSet();
        return c.json(userToProfileResponse(user, { hasPassword, federated, emailChangePending: emailChangeRequested }), 200);
      } catch (err) {
        // The email findOne pre-check can be raced; the unique index is the
        // final defence. Map its E11000 to EMAIL_TAKEN (the same code the
        // pre-check returns) instead of a generic validation error.
        if (mapDuplicateKeyError(err) === 'EMAIL_TAKEN') {
          return c.json(
            {
              status: 'error' as const,
              code: 'EMAIL_TAKEN' as const,
              message: 'It can not be changed to that mail address',
              errors: ['It can not be changed to that mail address'],
            },
            400,
          );
        }
        const errors = extractMongooseErrors(err, 'Failed to update profile');
        return c.json({ status: 'error' as const, message: errors[0], errors }, 400);
      }
    })
    .openapi(updateThemeRoute, async (c) => {
      const user = c.get('user');
      const { theme } = c.req.valid('json');

      try {
        // Lightweight, dedicated to the theme toggle: persist just the
        // theme so the `next-themes` change syncs across devices without
        // resubmitting the full profile form (name / email / lang).
        user.theme = theme;
        await user.save();
        return c.json({ status: 'ok' as const, theme }, 200);
      } catch (err) {
        const errors = extractMongooseErrors(err, 'Failed to update theme');
        return c.json({ status: 'error' as const, message: errors[0], errors }, 400);
      }
    })
    .openapi(uploadPictureRoute, async (c) => {
      const user = c.get('user');

      let parsed: Record<string, string | File | (string | File)[]>;
      try {
        parsed = await c.req.parseBody();
      } catch (err) {
        debug('parseBody error:', err);
        return c.json({ status: 'error' as const, message: 'File upload error.', errors: ['File upload error.'] }, 400);
      }

      const fileField = parsed['file'];
      const file =
        fileField instanceof File ? fileField : Array.isArray(fileField) ? fileField.find((entry): entry is File => entry instanceof File) : undefined;

      if (!file) {
        return c.json({ status: 'error' as const, message: 'No file provided.', errors: ['No file provided.'] }, 400);
      }

      // Judge the EFFECTIVE type (declared, or backfilled from the filename
      // when undeclared), not the raw `file.type`, so a client that sends no
      // Content-Type (CLI / curl / MCP) isn't rejected just for omitting it.
      // Acceptance is a finite list (mirroring the general attachment
      // allow-list's image types) plus an explicit size cap below.
      const effectiveMime = resolveEffectiveUploadMime(file);
      if (!PROFILE_PICTURE_ALLOWED_MIME.includes(effectiveMime)) {
        return c.json(
          {
            status: 'error' as const,
            message: 'File type error. Only image files is allowed to set as user picture.',
            errors: ['File type error. Only image files is allowed to set as user picture.'],
          },
          400,
        );
      }

      if (file.size > PROFILE_PICTURE_MAX_BYTES) {
        return c.json(
          {
            status: 'error' as const,
            message: 'File is too large. Profile pictures must be 5MB or smaller.',
            errors: ['File is too large. Profile pictures must be 5MB or smaller.'],
          },
          400,
        );
      }

      const fileUploader = FileUploader(crowi);
      let tmpPath: string | null = null;

      try {
        const persisted = await persistUploadToTmp(file, crowi.tmpDir);
        tmpPath = persisted.tmpPath;

        // Match the legacy `tmpFile.filename + tmpFile.originalname` shape so
        // `createUserPictureFilePath` infers the same extension as before.
        const combined = path.basename(persisted.tmpPath) + persisted.originalname;
        const ext = combined.match(/(.*)(?:\.([^.]+$))/)?.[2] || '';
        const filePath = User.createUserPictureFilePath(user, ext);

        const tmpFileStream = createReadStream(persisted.tmpPath, {
          flags: 'r',
          mode: 0o666,
          autoClose: true,
        });

        await fileUploader.uploadFile(filePath, persisted.mimetype, tmpFileStream, {});
        // Persist the STABLE proxy URL, not a signed one: `user.image`
        // is stored in the DB and served verbatim, so a time-limited
        // S3 signed URL would 403 once its (5-minute) TTL elapsed.
        const imageUrl = fileUploader.persistentUrl(filePath);

        await new Promise<void>((resolve, reject) => {
          user.updateImage(imageUrl, (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          });
        });

        cleanupTmp(persisted.tmpPath);
        tmpPath = null;

        return c.json({ status: true, url: imageUrl, message: '' }, 200);
      } catch (err) {
        debug('Uploading error:', err);
        if (tmpPath) cleanupTmp(tmpPath);
        return c.json(
          {
            status: 'error' as const,
            message: 'Error while uploading file',
            errors: ['Error while uploading file'],
          },
          400,
        );
      }
    })
    .openapi(deletePictureRoute, async (c) => {
      const user = c.get('user');

      return new Promise((resolve) => {
        // TODO: Also delete from S3/storage. Mirrors the ts-rest TODO.
        user.deleteImage((err: Error | null) => {
          if (err) {
            debug('Error deleting image:', err);
            resolve(
              c.json(
                {
                  status: 'error' as const,
                  message: 'Failed to delete profile picture',
                  errors: ['Failed to delete profile picture'],
                },
                400,
              ),
            );
            return;
          }
          resolve(c.json({ status: 'ok' as const, message: 'Deleted profile picture' }, 200));
        });
      });
    })
    .openapi(updatePasswordRoute, async (c) => {
      if (!isWebSession(c)) return c.json(PASSWORD_WEB_ONLY_BODY, 403);
      const user = c.get('user');
      const { oldPassword, newPassword } = c.req.valid('json');

      if (!user.isEmailSet()) {
        return c.json(
          {
            status: 'error' as const,
            message: 'Email must be set before setting password',
            errors: ['Email must be set before setting password'],
          },
          400,
        );
      }

      const userWithSecrets = await user.populateSecrets();
      const hasPassword = userWithSecrets.isPasswordSet();

      if (hasPassword) {
        if (!oldPassword) {
          return c.json(
            {
              status: 'error' as const,
              message: 'Current password is required',
              errors: ['Current password is required'],
            },
            400,
          );
        }
        if (oldPassword.length < 6) {
          return c.json(
            {
              status: 'error' as const,
              message: 'Current password must be at least 6 characters',
              errors: ['Current password must be at least 6 characters'],
            },
            400,
          );
        }
        if (!userWithSecrets.isPasswordValid(oldPassword)) {
          return c.json(
            {
              status: 'error' as const,
              message: 'Wrong current password',
              errors: ['Wrong current password'],
            },
            400,
          );
        }
      }

      // Changing your password ends every other session. In ONE update we
      // store the new hash and bump both revocation counters:
      //
      //  - `authVersion` strands every web-session token minted earlier —
      //    including the one an attacker may already hold. Without this a
      //    password change protected nothing for up to the refresh token's
      //    30 days.
      //  - `passwordResetGeneration` kills any password-reset link still
      //    in flight, which would otherwise let a stale mail link undo the
      //    change.
      //  - `mfaFenceVersion` voids any pending second-factor challenge.
      //
      // Personal access tokens and OAuth grants deliberately survive: they
      // are separate credentials with their own revocation UI, and killing
      // them here would silently break integrations on a routine password
      // rotation.
      try {
        userWithSecrets.setPassword(newPassword);
        // `user` is what the middleware authenticated: a session revoked or an account disabled since then writes nothing.
        const updated = await User.findOneAndUpdate(
          { _id: user._id, status: User.STATUS_ACTIVE, authVersion: versionMatch(user.authVersion ?? 0) },
          { $set: { password: userWithSecrets.password }, $inc: { authVersion: 1, passwordResetGeneration: 1, mfaFenceVersion: 1 } },
          { returnDocument: 'after' },
        );
        if (!updated) {
          return c.json({ status: 'error' as const, message: 'Failed to update password', errors: ['Failed to update password'] }, 400);
        }

        // Security notification — best-effort, never fails the change.
        void crowi
          .getMailer()
          .sendPasswordChangedNotice(updated.email, updated.lang)
          .catch((mailErr) => debug('failed to send password-changed notice:', mailErr));

        // The revocation above also invalidated the caller's own token, so
        // hand back a pair minted under the new generation — otherwise the
        // tab that just changed the password would be signed out.
        // The session keeps the way it signed in; one older than that record carries no MFA assurance.
        const session = c.get('authContext');
        const tokens = reissueSession(crowi, {
          user: updated,
          amr: (session.kind === 'web' && session.amr) || [],
          authTime: (session.kind === 'web' && session.authTime) || unixSeconds(new Date()),
        });
        return c.json({ status: 'ok' as const, message: 'Password updated', ...tokens }, 200);
      } catch (err) {
        debug('Error updating password:', err);
        const errors = extractMongooseErrors(err, 'Failed to update password');
        return c.json({ status: 'error' as const, message: errors[0] || 'Failed to update password', errors }, 400);
      }
    })
    .openapi(recentlyViewedPagesRoute, async (c) => {
      const user = c.get('user');
      try {
        // Read 6 to absorb at most one root-portal entry; the dropdown
        // shows 5. Same logic as the ts-rest handler.
        const ids: string[] = (await crowi.lru.get(user._id.toString(), 6)) ?? [];
        if (ids.length === 0) {
          return c.json({ pages: [] }, 200);
        }

        // Only Pages the caller may still read: the list remembers every Page once viewed, including ones whose
        // access has since been lost.
        // eslint-disable-next-line no-restricted-syntax -- batch-decided by authorizePagesRead right below; only allowed pages are returned
        const found = (await Page.findPagesByIds(ids, { select: PAGE_LIST_PAGE_SELECT })) as PageDocument[];
        const decisions = found.length > 0 ? await authorizePagesRead(crowi, found, user._id, 'read', { lifecycle: 'any' }) : new Map();
        const byId = new Map<string, PageDocument>();
        for (const p of found) if (decisions.get(p._id.toString()) === 'allow') byId.set(p._id.toString(), p);

        const ordered: PageDocument[] = [];
        for (const id of ids) {
          const p = byId.get(id);
          if (!p || p.path === '/') continue;
          ordered.push(p);
          if (ordered.length >= 5) break;
        }

        // D-2 — one batched enrichment call for the final (already
        // ordered / capped at 5) set, not one call per LRU id.
        const enrichedPages = await populatePageRelationData(crowi, ordered, user);
        return c.json({ pages: enrichedPages.map((p) => pageToListRowResponse(p)) }, 200);
      } catch (err) {
        debug('recentlyViewedPages: lru / populate failed: %s', (err as Error).message);
        // Legacy parity: surface lru/populate errors as an empty list
        // rather than a 5xx so the dropdown UI degrades gracefully.
        return c.json({ pages: [] }, 200);
      }
    })
    .openapi(myRolesRoute, async (c) => {
      const user = c.get('user');
      const [roles, everyone] = await Promise.all([readOwnRoleNames(crowi, user._id), readEveryoneRole(crowi)]);
      return c.json({ roles, implicitRoles: everyone ? [{ id: everyone._id.toHexString(), name: everyone.displayName }] : [] }, 200);
    });
};
