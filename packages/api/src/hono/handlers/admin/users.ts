/**
 * RFC-0006 Phase 4 Batch 9 — `admin.users` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/admin/users.ts`. 10 admin-only
 * endpoints — see the contract header for the full list.
 *
 * Auth:
 *   - Admin-only via broad `createJwtAdminRequired(crowi)` apply on
 *     `/admin/users/*` + the bare `/admin/users` path.
 *
 * Logic parity:
 *   - Same `buildSearchFilter` regex-escape semantics as the legacy ts-rest
 *     era. Per-email `inviteUsers` row disambiguation (created / exists /
 *     failed) uses the same `$in` follow-up over null-row emails.
 */
import { adminUsersRoutes, type InvitedUserResult } from '@crowi/api-contract';
import Debug from 'debug';

import { hasLinkedFederatedIdentity, removeIdentityAndJournal } from 'src/auth/auth-provider-linking';
import { isPasswordSignInAdminOnly } from 'src/auth/sign-in-policy';
import type Crowi from 'src/crowi';
import { ImportEmailSetupRequiredError, requiresImportEmailSetup, type UserDocument, type UserModel } from 'src/models/user';
import { appendAdminActionAudit } from 'src/service/admin-action-audit';
import { disableTwoFactorByOperator, readTwoFactorSummaries } from 'src/service/mfa-operator-recovery';
import { issueAdminPasswordResetLink } from 'src/service/password-reset-link';
import { drainUserActivation } from 'src/services/auth-registration';
import { createPager, MAX_PAGE_LIST } from 'src/util/admin-pager';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { isReservedAccountEmail, RESERVED_ACCOUNT_EMAIL_MESSAGE } from 'src/util/reserved-account-email';
import { isValidObjectId, toAdminUserPublic } from 'src/util/ts-rest-helpers';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';
import { hasRecentSignIn, RECENT_AUTH_BODY } from '../_helpers/passkey-http';

const debug = Debug('crowi:hono:handlers:admin:users');

const ADMIN_PAGINATE_SORT = { status: 1, username: 1, createdAt: 1 } as const;
const ADMIN_PAGINATE_SELECT = '-password -googleId -githubId';
const REGEX_META = /[-/\\^$*+?.()|[\]{}]/g;
const escapeRegex = (s: string): string => s.replace(REGEX_META, '\\$&');

const buildSearchFilter = (q: string | undefined): { $or?: Record<string, { $regex: string; $options: string }>[] } => {
  if (!q) return {};
  const trimmed = q.trim();
  if (trimmed.length === 0) return {};
  const firstSpace = trimmed.indexOf(' ');
  const $regex = firstSpace === -1 ? escapeRegex(trimmed) : `${escapeRegex(trimmed.slice(0, firstSpace))}|${escapeRegex(trimmed.slice(firstSpace + 1))}`;
  return {
    $or: ['username', 'name', 'email'].map((field) => ({
      [field]: { $regex, $options: 'i' },
    })),
  };
};

const invalidIdBody = (id: string) => ({
  error: { code: 'VALIDATION_ERROR' as const, message: `Invalid user id: ${id}` },
});
const userNotFoundBody = { error: { code: 'NOT_FOUND' as const, message: 'User not found' as const } } as const;
const emailConflictBody = { error: { code: 'CONFLICT' as const, message: 'Email is already in use by another user' as const } } as const;
const notInvitedConflictBody = {
  error: { code: 'CONFLICT' as const, message: 'Only invited (never-activated) users can be removed' as const },
} as const;
const notInvitedResendConflictBody = {
  error: { code: 'CONFLICT' as const, message: 'Only invited (never-activated) users have a pending invite to resend' as const },
} as const;
const emailLockedByFederatedIdentityBody = {
  error: {
    code: 'EMAIL_LOCKED_BY_FEDERATED_IDENTITY' as const,
    message: 'Email address is managed by a linked external account and cannot be changed here' as const,
  },
} as const;
const cannotUnlinkSelfBody = {
  error: { code: 'CANNOT_UNLINK_SELF' as const, message: 'An admin cannot unlink their own federated identity from here' as const },
} as const;
const adminPasswordRequiredBody = {
  error: {
    code: 'ADMIN_PASSWORD_REQUIRED' as const,
    message: 'Password sign-in is for administrators only, so an administrator needs a password' as const,
  },
} as const;
const notLinkedBody = {
  error: { code: 'NOT_LINKED' as const, message: 'This user has no identity for that provider' as const },
} as const;
const mailNotConfiguredBody = {
  error: { code: 'MAIL_NOT_CONFIGURED' as const, message: 'Mail is not configured. Set it up in the admin mail settings first.' as const },
} as const;
const clientUrlNotConfiguredBody = {
  error: {
    code: 'CLIENT_URL_NOT_CONFIGURED' as const,
    message: 'CLIENT_URL is not set, so the mailed link could not be opened. Set it on the server first.' as const,
  },
} as const;
const cannotResetSelfBody = {
  error: { code: 'CANNOT_RESET_SELF' as const, message: 'Change your own password in your personal settings' as const },
} as const;
const cannotResetOwnTwoFactorBody = {
  error: { code: 'CANNOT_RESET_SELF' as const, message: 'Change your own two-step verification in your personal settings' as const },
} as const;
const invalidReasonBody = { error: { code: 'VALIDATION_ERROR' as const, message: 'The reason must be 1 to 500 characters' } } as const;
/** A mail server that does not answer must not outlast the screen's own timeout: the removal has already happened. */
const TWO_FACTOR_NOTICE_TIMEOUT_MS = 10_000;
const reservedEmailConflictBody = { error: { code: 'CONFLICT' as const, message: RESERVED_ACCOUNT_EMAIL_MESSAGE } } as const;
const importEmailSetupConflictBody = {
  error: { code: 'CONFLICT' as const, message: 'Set a real email address before activating this imported user' },
} as const;
const mailDeliveryFailedBody = {
  error: { code: 'MAIL_DELIVERY_FAILED' as const, message: 'The password reset mail could not be sent' as const },
} as const;
const notActiveResetConflictBody = {
  error: { code: 'CONFLICT' as const, message: 'Only active users can be sent a password reset link' as const },
} as const;

type LegacyInvitedUserRow = {
  email: string;
  password: string | null;
  user: UserDocument | null;
};

const createUsersByInvitationAsync = (User: UserModel, emailList: string[]): Promise<LegacyInvitedUserRow[]> =>
  new Promise((resolve, reject) => {
    User.createUsersByInvitation(emailList, (err: Error | null, list: LegacyInvitedUserRow[]) => {
      if (err) return reject(err);
      resolve(list);
    });
  });

const promisifyMethod = <T>(invoker: (cb: (err: Error | null, data: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => {
    invoker((err, data) => {
      if (err) return reject(err);
      resolve(data);
    });
  });

const findExistingEmails = async (User: UserModel, emails: string[]): Promise<Set<string>> => {
  const docs = (await User.find({ email: { $in: emails } }, 'email').lean()) as { email: string }[];
  return new Set(docs.map((doc) => doc.email));
};

const toInvitedUserResults = async (User: UserModel, rows: LegacyInvitedUserRow[]): Promise<InvitedUserResult[]> => {
  const nullEmails = rows.filter((row) => !row.user).map((row) => row.email);
  const existingEmails = nullEmails.length === 0 ? new Set<string>() : await findExistingEmails(User, nullEmails);

  return rows.map((row) => {
    if (row.user) return { email: row.email, status: 'created' as const, userId: row.user._id.toString() };
    if (existingEmails.has(row.email)) return { email: row.email, status: 'exists' as const };
    return { email: row.email, status: 'failed' as const };
  });
};

export const registerAdminUsersRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const User = crowi.model('User');

  app.use('/admin/users/*', createJwtAdminRequired(crowi));
  app.use('/admin/users', createJwtAdminRequired(crowi));

  /**
   * Sign the user out, remove their password and mail them a reset link. `inactive` changed nothing;
   * `mail-failed` leaves the user without a password or a link. The sender's error goes to the debug log only.
   */
  const sendAdminResetLink = async (userId: UserDocument['_id'], actorId: UserDocument['_id']) => {
    const issued = await issueAdminPasswordResetLink(crowi, userId, actorId);
    if (!issued) return { kind: 'inactive' as const };
    try {
      await crowi.getMailer().sendAdminPasswordResetLink(issued.user.email, issued.user.lang, issued.url);
    } catch {
      debug('failed to send the admin password-reset mail: userId=%s', userId);
      return { kind: 'mail-failed' as const };
    }
    return { kind: 'mailed' as const, user: issued.user };
  };

  const sendTwoFactorRemovedNotice = async (user: Pick<UserDocument, 'email' | 'lang'>, passkeysRemoved: boolean): Promise<'sent' | 'failed'> => {
    const mailer = crowi.getMailer();
    if (!user.email || !mailer.isConfigured()) return 'failed';
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'failed'>((resolve) => {
      timer = setTimeout(() => resolve('failed'), TWO_FACTOR_NOTICE_TIMEOUT_MS);
    });
    const attempt = mailer.sendTwoFactorRemovedNotice(user.email, user.lang, passkeysRemoved).then(
      () => 'sent' as const,
      (err: Error) => {
        debug('failed to send the two-factor removal mail: %s', err.name);
        return 'failed' as const;
      },
    );
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };

  return app
    .openapi(adminUsersRoutes.listUsersRoute, async (c) => {
      try {
        const { q, status, page, limit } = c.req.valid('query');
        const filter = { ...buildSearchFilter(q), ...(status !== undefined ? { status } : {}) };
        const result = await User.paginate(filter, {
          page,
          limit,
          sort: ADMIN_PAGINATE_SORT,
          select: ADMIN_PAGINATE_SELECT,
        });
        // mongoose-paginate-v2 renames total→totalDocs and pages→totalPages;
        // absorb the rename here so the AdminPager JSON contract is unchanged.
        const pager = createPager(result.totalDocs, result.page ?? page, result.totalPages, MAX_PAGE_LIST);

        // One query for the whole page (never per-row) — `{userId, provider}`
        // is an existing index. Issued unconditionally (even for an empty
        // page) so "exactly one UserIdentity query per list call" stays
        // literally true rather than "zero or one".
        const UserIdentity = crowi.model('UserIdentity');
        const userIds = result.docs.map((doc) => doc._id);
        const identityRows = await UserIdentity.find({ userId: { $in: userIds } }).select('userId provider');
        const providersByUserId = new Map<string, string[]>();
        for (const row of identityRows) {
          const key = row.userId.toString();
          const providers = providersByUserId.get(key);
          if (providers) providers.push(row.provider);
          else providersByUserId.set(key, [row.provider]);
        }

        // One query for the page's activation records too: the home Page state shown beside each account.
        const activations = (await crowi
          .model('UserActivation')
          .find({ userId: { $in: userIds } })
          .select('userId status homeState homeCode')
          .lean()) as { userId: { toString(): string }; status: string; homeState?: string; homeCode?: string | null }[];
        const homeByUserId = new Map(
          activations.map((row) => [
            row.userId.toString(),
            {
              state: (row.status === 'done' ? 'done' : (row.homeState ?? 'pending')) as 'pending' | 'done' | 'blocked',
              code: row.status === 'done' ? null : (row.homeCode ?? null),
            },
          ]),
        );

        const twoFactorByUserId = await readTwoFactorSummaries(crowi, userIds);

        return c.json(
          {
            users: result.docs.map((doc) => ({
              ...toAdminUserPublic(doc),
              linkedProviders: providersByUserId.get(doc._id.toString()) ?? [],
              home: homeByUserId.get(doc._id.toString()) ?? { state: 'none' as const, code: null },
              twoFactor: twoFactorByUserId.get(doc._id.toString()) ?? { enabled: false, passkeyCount: 0, backupCodesSaved: null },
              ...(doc.importProvenance ? { imported: true as const } : {}),
              ...(requiresImportEmailSetup(doc) ? { hasPlaceholderEmail: true as const } : {}),
            })),
            pager,
          },
          200,
        );
      } catch (err) {
        debug('listUsers error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.retryUserHomeRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user || user.status !== User.STATUS_ACTIVE) return c.json(userNotFoundBody, 404);
        // The activation's own drain, run on an administrator's request: the home Page is decided under the user's
        // activation exactly as on sign-in, and the account itself is left as it is.
        await crowi.model('UserActivation').ensurePendingMarker(user._id);
        const outcome = await drainUserActivation(crowi, user._id);
        if (outcome.state === 'done') return c.json({ state: 'done' as const, code: null }, 200);
        if (outcome.state === 'blocked')
          return c.json({ error: { code: outcome.code, message: 'The home Page path is held by a Page this user cannot use' } }, 409);
        return c.json({ state: 'pending' as const, code: outcome.state === 'holding' ? 'activation-busy' : outcome.code }, 202);
      } catch (err) {
        debug('retryUserHome error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.searchUsersByEmailRoute, async (c) => {
      try {
        const { email } = c.req.valid('query');
        const users: UserDocument[] = await User.findUsersByPartOfEmail(email, {});
        return c.json({ users: users.map(toAdminUserPublic) }, 200);
      } catch (err) {
        debug('searchUsersByEmail error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.inviteUsersRoute, async (c) => {
      const body = c.req.valid('json');
      const emailList = body.emailList.map((email: string) => email.trim()).filter((email: string) => email.length > 0);
      if (emailList.length === 0) {
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR' as const,
              message: 'emailList must contain at least one non-empty email',
            },
          },
          400,
        );
      }
      if (!crowi.getMailer().isConfigured()) return c.json(mailNotConfiguredBody, 409);
      try {
        const rows = await createUsersByInvitationAsync(User, emailList);
        const results = await toInvitedUserResults(User, rows);
        return c.json({ results }, 200);
      } catch (err) {
        debug('inviteUsers error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.editUserRoute, async (c) => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);

      try {
        const user = (await User.findById(id).exec()) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);

        // Email moved to its own route (PUT /admin/users/:id/email), which is
        // where the federated-identity lock is enforced — this route only
        // ever writes `name`, so it never collides on the unique email index.
        user.name = body.name;
        const updated = (await user.save()) as UserDocument;
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch (err) {
        debug('editUser error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.makeAdminRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        // Checked at promotion time only: an administrator who has no password later is not demoted.
        if (!user.admin && isPasswordSignInAdminOnly(crowi) && !(await user.populateSecrets()).isPasswordSet()) {
          return c.json(adminPasswordRequiredBody, 409);
        }
        const updated = await promisifyMethod<UserDocument>((cb) => user.makeAdmin(cb));
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch {
        debug('makeAdmin failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.removeFromAdminRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        const updated = await promisifyMethod<UserDocument>((cb) => user.removeFromAdmin(cb));
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch {
        debug('removeFromAdmin failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.activateUserRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        const updated = await promisifyMethod<UserDocument>((cb) => user.statusActivate(cb));
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch (err) {
        if (err instanceof ImportEmailSetupRequiredError) return c.json(importEmailSetupConflictBody, 409);
        debug('activateUser failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.suspendUserRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        const updated = await promisifyMethod<UserDocument>((cb) => user.statusSuspend(cb));
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch {
        debug('suspendUser failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.resetPasswordRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const exists = (await User.findById(id)) as UserDocument | null;
        if (!exists) return c.json(userNotFoundBody, 404);
        // The reset removes the password first: a sole admin whose mail never arrives could not sign in again.
        if (String(c.get('user')._id) === String(exists._id)) return c.json(cannotResetSelfBody, 409);
        if (!crowi.getMailer().isConfigured()) return c.json(mailNotConfiguredBody, 409);
        if (!crowi.getBaseUrl()) return c.json(clientUrlNotConfiguredBody, 409);
        if (exists.status !== User.STATUS_ACTIVE) return c.json(notActiveResetConflictBody, 409);
        // Before the record, the generations and the credentials move.
        if (isReservedAccountEmail(exists.email)) return c.json(reservedEmailConflictBody, 409);

        // Recorded before the user is touched: a reset that cannot be recorded does not happen.
        await appendAdminActionAudit(crowi, { actorId: c.get('user')._id, kind: 'user.password-reset', target: { userId: exists._id } });

        const outcome = await sendAdminResetLink(exists._id, c.get('user')._id);
        if (outcome.kind === 'inactive') return c.json(notActiveResetConflictBody, 409);
        if (outcome.kind === 'mail-failed') return c.json(mailDeliveryFailedBody, 502);
        return c.json({ user: toAdminUserPublic(outcome.user) }, 200);
      } catch {
        debug('resetPassword failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.resetTwoFactorRoute, async (c) => {
      const { id } = c.req.valid('param');
      const { reason } = c.req.valid('json');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      const operator = c.get('user');
      if (String(operator._id) === id) return c.json(cannotResetOwnTwoFactorBody, 409);
      if (!hasRecentSignIn(c)) return c.json(RECENT_AUTH_BODY, 409);

      try {
        const target = (await User.findById(id).select('email lang status').read('primary')) as UserDocument | null;
        if (!target || target.status === User.STATUS_DELETED) return c.json(userNotFoundBody, 404);

        const result = await disableTwoFactorByOperator(crowi, { userId: id, reason, actorId: String(operator._id) });
        if (!result.ok) return result.reason === 'invalid-reason' ? c.json(invalidReasonBody, 400) : c.json(userNotFoundBody, 404);
        if (!result.changed) return c.json({ removed: false as const }, 200);

        const mail = await sendTwoFactorRemovedNotice(target, result.passkeysRemoved > 0);
        return c.json({ removed: true as const, auditRecorded: result.auditRecorded, mail, linkedProviders: result.linkedProviders }, 200);
      } catch (err) {
        debug('resetTwoFactor error: %s', (err as Error).name);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.resendInviteRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        if (!crowi.getMailer().isConfigured()) return c.json(mailNotConfiguredBody, 409);
        // A resend only makes sense for a user who has a pending invite —
        // i.e. one still in STATUS_INVITED (never accepted). Anyone who has
        // accepted (or was never invited) has no invite to re-send.
        if (user.status !== User.STATUS_INVITED) return c.json(notInvitedResendConflictBody, 409);
        if (isReservedAccountEmail(user.email)) return c.json(reservedEmailConflictBody, 409);
        // sendInvitationMail issues a fresh stateless invite token and sends
        // the invitation email; it throws on a send failure, which we surface
        // as a 500 (the resend's whole purpose is delivery, so unlike the
        // batch invite a failure must not be swallowed here).
        await User.sendInvitationMail(user);
        return c.json({ user: toAdminUserPublic(user) }, 200);
      } catch {
        debug('resendInvite failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.updateUserEmailRoute, async (c) => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      // Before the lookup, the audit row and the change, and for a resubmitted current value too.
      if (isReservedAccountEmail(body.email)) return c.json(reservedEmailConflictBody, 409);
      try {
        const [user, duplicate] = (await Promise.all([User.findById(id).exec(), User.findUserByEmail(body.email)])) as [
          UserDocument | null,
          UserDocument | null,
        ];
        if (!user) return c.json(userNotFoundBody, 404);

        // Checked BEFORE the duplicate-email conflict: a linked user's email
        // change to a different address is refused for the federation-lock
        // reason regardless of whether that address also happens to collide
        // with someone else's account (AC-2 — one cause, one code). Gated on
        // an actual address change, same as the self-service `/me` lock: a
        // same-email resubmission touches no UserIdentity query and is never
        // refused (spec Performance/resource limit clause).
        if (body.email !== user.email && (await hasLinkedFederatedIdentity(crowi, user._id))) {
          return c.json(emailLockedByFederatedIdentityBody, 409);
        }

        if (duplicate && !user.equals(duplicate)) return c.json(emailConflictBody, 409);

        // Resubmitting the current address must not sign the user out.
        if (body.email === user.email) return c.json({ user: toAdminUserPublic(user) }, 200);

        // Whoever can move the address can receive the reset link, so the change itself is recorded.
        await appendAdminActionAudit(crowi, { actorId: c.get('user')._id, kind: 'user.email-change', target: { userId: user._id } });

        const updated = await user.updateEmail(body.email);
        if (!updated) return c.json(userNotFoundBody, 404);
        return c.json({ user: toAdminUserPublic(updated) }, 200);
      } catch (err) {
        // The findUserByEmail pre-check can be raced; the unique index is the
        // final defence. Surface its E11000 as the same 409 conflict.
        if (isDuplicateKeyError(err)) return c.json(emailConflictBody, 409);
        debug('updateUserEmail failed: userId=%s', id);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.unlinkUserIdentityRoute, async (c) => {
      const { id, provider } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);

        // A password-less admin locking themselves out is a structural risk this route refuses.
        const operatingUser = c.get('user');
        if (String(operatingUser._id) === String(user._id)) {
          return c.json(cannotUnlinkSelfBody, 409);
        }

        const identity = await crowi.model('UserIdentity').findOne({ userId: user._id, provider });
        if (!identity) return c.json(notLinkedBody, 404);

        // Unlike the self-service unlink (which refuses a user with no password), the admin path goes through
        // and mails them a reset link: it exists to recover a compromised provider account. The password hash
        // is not part of the default projection, hence `populateSecrets()`.
        const needsReset = !(await user.populateSecrets()).isPasswordSet() && user.status === User.STATUS_ACTIVE;
        if (needsReset && !crowi.getMailer().isConfigured()) return c.json(mailNotConfiguredBody, 409);
        if (needsReset && !crowi.getBaseUrl()) return c.json(clientUrlNotConfiguredBody, 409);

        await appendAdminActionAudit(crowi, {
          actorId: operatingUser._id,
          kind: 'user.identity-unlink',
          target: { userId: user._id, provider },
          ...(needsReset ? { detail: 'password-reset' } : {}),
        });

        // Same removal steps as the self-service unlink (shared helper), so
        // the f4143f14 journal-row fix protects this path too.
        await removeIdentityAndJournal(crowi, user, provider, { actorId: operatingUser._id });

        // After the removal: signing the user out also cuts a session opened through the removed identity,
        // which could otherwise set a password without knowing an old one.
        const outcome = needsReset ? await sendAdminResetLink(user._id, c.get('user')._id) : null;
        const passwordSetup = outcome === null || outcome.kind === 'inactive' ? null : outcome.kind;
        const current = outcome?.kind === 'mailed' ? outcome.user : user;

        return c.json({ user: toAdminUserPublic(current), passwordSetup }, 200);
      } catch (err) {
        debug('unlinkUserIdentity error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.pendingUsersCountRoute, async (c) => {
      try {
        const count = await User.countDocuments({ status: User.STATUS_REGISTERED });
        return c.json({ count }, 200);
      } catch (err) {
        debug('pendingUsersCount error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminUsersRoutes.deleteUserRoute, async (c) => {
      const { id } = c.req.valid('param');
      if (!isValidObjectId(id)) return c.json(invalidIdBody(id), 400);
      try {
        const user = (await User.findById(id)) as UserDocument | null;
        if (!user) return c.json(userNotFoundBody, 404);
        // Physical removal is restricted to never-activated (INVITED) users;
        // activated users must go through the suspend/logical-delete flow.
        if (user.status !== User.STATUS_INVITED) return c.json(notInvitedConflictBody, 409);
        try {
          await promisifyMethod<1 | null>((cb) => User.removeCompletelyById(id, cb));
        } catch (removeErr) {
          // removeCompletelyById re-checks the status and rejects if the user
          // is no longer INVITED (e.g. activated by a concurrent request
          // between our pre-check and the delete). Re-read to tell that race
          // apart from a genuine failure and surface it as 409, not 500.
          const current = (await User.findById(id)) as UserDocument | null;
          if (current && current.status !== User.STATUS_INVITED) return c.json(notInvitedConflictBody, 409);
          throw removeErr;
        }
        return c.json({ deletedId: id }, 200);
      } catch (err) {
        debug('deleteUser error: %s', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
