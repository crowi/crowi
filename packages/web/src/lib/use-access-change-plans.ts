'use client';

import {
  type AccessChangeAcknowledgement,
  type AccessChangePlan,
  AccessChangePlanSchema,
  AccessChangeRejectionSchema,
  type AccessChangeReview,
  AccessChangeReviewSchema,
  type LinkClaimRetirementConfirmation,
  LinkClaimRetirementConfirmationSchema,
} from '@crowi/api-contract';
import { type QueryClient, type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AccessChangeOp, reviewFingerprint } from './access-change-plan-view';
import { apiClient } from './api-client';
import { adminAccessKeys, adminRoleKeys } from './use-admin-access';
import { myRolesKeys } from './use-my-roles';
import { invalidateAfterPageAccessChange, PageAccessReadError } from './use-page-access';

/**
 * A permission-change plan's review screen: the status read, and the review / approve / resume / reject writes.
 *
 * - A response is judged by its body, never by its HTTP status: a 200 can carry a failed execution, and a body that
 *   does not parse is "unknown", not a success.
 * - The status read decides whether the plan may be shown at all. A 401 / 403 / 404 on it is data (`denied`), so it
 *   replaces the plan that was shown before and survives a later failed read.
 * - Everything the runner holds (review, confirmation view, resend body, last refusal) is bound to the
 *   {actorId, planId} it was taken under; the account switch does not unmount the screen, so a value that no longer
 *   matches is dropped, and so is a response that comes back for another binding.
 * - A plan the reader may review is reviewed once on arrival. An approval re-takes that review first and is sent only
 *   when the new one says the same as what was on the screen, so nothing unseen is ever approved.
 */

export const accessChangePlanKeys = {
  all: ['access-change-plans'] as const,
  detail: (actorId: string | null, planId: string) => [...accessChangePlanKeys.all, actorId ?? '', planId] as const,
};

type WireResponse = { status: number; json: () => Promise<unknown> };

export type AccessChangeRefused = {
  kind: 'refused';
  status: number;
  code: string;
  retryAt?: string;
  /** The link-claim warning of a refused approval, only when its details are complete. */
  linkClaimConfirmation?: LinkClaimRetirementConfirmation;
};
export type AccessChangeUnknown = { kind: 'unknown'; reason: 'transport' | 'schema' };
export type AccessChangePlanOutcome = { kind: 'plan'; plan: AccessChangePlan } | AccessChangeRefused | AccessChangeUnknown;
export type AccessChangeBlocked = { kind: 'blocked' };

type Envelope = { kind: 'ok'; body: unknown } | AccessChangeRefused | AccessChangeUnknown;

async function readEnvelope(response: WireResponse): Promise<Envelope> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: 'unknown', reason: 'schema' };
  }
  if (response.status >= 200 && response.status < 300) return { kind: 'ok', body };
  const error = (body as { error?: { code?: unknown; details?: { retryAt?: unknown } } } | null)?.error;
  if (!error || typeof error.code !== 'string') return { kind: 'unknown', reason: 'schema' };
  const retryAt = typeof error.details?.retryAt === 'string' ? error.details.retryAt : undefined;
  const refused: AccessChangeRefused = { kind: 'refused', status: response.status, code: error.code, ...(retryAt ? { retryAt } : {}) };
  if (error.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED') {
    // Only a complete warning is asked about; one that lost a field stays an ordinary refusal and is never sent again by itself.
    const warning = LinkClaimRetirementConfirmationSchema.safeParse(error.details);
    if (warning.success) refused.linkClaimConfirmation = warning.data;
  }
  return refused;
}

/** approve / resume / status response -> plan, refused or unknown. */
export async function readAccessChangePlanOutcome(response: WireResponse): Promise<AccessChangePlanOutcome> {
  const envelope = await readEnvelope(response);
  if (envelope.kind !== 'ok') return envelope;
  const parsed = AccessChangePlanSchema.safeParse(envelope.body);
  return parsed.success ? { kind: 'plan', plan: parsed.data } : { kind: 'unknown', reason: 'schema' };
}

export type AccessChangePlanRead = { kind: 'plan'; plan: AccessChangePlan } | { kind: 'denied'; status: 401 | 403 | 404; code: string | undefined };

const DENIED_STATUSES = [401, 403, 404];

/** Applied is the only observation that changes what other screens show. */
const isApplied = (plan: AccessChangePlan): boolean => plan.execution?.outcome === 'applied' || plan.execution?.outcome === 'applied-then-superseded';

export const ACCESS_CHANGE_POLL_MS = 5000;

export function invalidateAfterAccessChangeApplied(client: QueryClient): void {
  invalidateAfterPageAccessChange(client);
  void client.invalidateQueries({ queryKey: adminRoleKeys.all });
  void client.invalidateQueries({ queryKey: [...adminAccessKeys.all, 'audit'] });
  void client.invalidateQueries({ queryKey: myRolesKeys.all });
}

export function useAccessChangePlan(input: { actorId: string | null; planId: string }): UseQueryResult<AccessChangePlanRead, Error> {
  const { actorId, planId } = input;
  return useQuery<AccessChangePlanRead, Error>({
    queryKey: accessChangePlanKeys.detail(actorId, planId),
    enabled: actorId !== null,
    retry: false,
    refetchOnMount: 'always',
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      let response: WireResponse;
      try {
        response = await apiClient['access-change-plans'][':planId'].$get({ param: { planId } }, { init: { signal } });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error('Failed to reach the server');
      }
      const outcome = await readAccessChangePlanOutcome(response);
      if (outcome.kind === 'plan') return outcome;
      if (outcome.kind === 'refused') {
        if (DENIED_STATUSES.includes(outcome.status)) return { kind: 'denied', status: outcome.status as 401 | 403 | 404, code: outcome.code };
        throw new PageAccessReadError(outcome.status, outcome.code);
      }
      throw new Error(outcome.reason === 'schema' ? 'Unexpected plan response' : 'Failed to reach the server');
    },
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.kind === 'plan' && data.plan.state === 'executing' && data.plan.execution?.pendingReason === 'in-progress' ? ACCESS_CHANGE_POLL_MS : false;
    },
  });
}

type Scope = { actorId: string; planId: string };
const scopeKey = (scope: Scope): string => `${scope.actorId}\u0000${scope.planId}`;

export type HeldReview = { reviewId: string; digest: string; requiredAcknowledgements: AccessChangeAcknowledgement[]; fingerprint: string };
export type ReviewDisplay = Pick<AccessChangeReview, 'hasChanges' | 'approvable' | 'diff' | 'impact' | 'risk' | 'everyoneRoleId' | 'roleNames' | 'userNames'>;
export type HeldSend = { op: 'approve' | 'resume'; body: unknown };
export type { AccessChangeOp };
export type LastResult = {
  op: AccessChangeOp;
  outcome: AccessChangeRefused | AccessChangeUnknown;
  /** The review an approval was sent for, so a warning it drew belongs to that review alone. */
  reviewId?: string;
};

type Bound<T> = { key: string; value: T };
type TakenReview = { review: HeldReview; display: ReviewDisplay };

/** Refusals after which the review taken so far no longer applies. */
const REVIEW_DROPPING_CODES = new Set(['REVIEW_STALE', 'PLAN_STALE', 'PLAN_EXPIRED', 'PLAN_REJECTED', 'NO_ACTIONABLE_MANAGER', 'NO_CHANGES']);

export function useAccessChangePlanRunner(input: { actorId: string | null; planId: string }) {
  const { actorId, planId } = input;
  const client = useQueryClient();
  const status = useAccessChangePlan(input);
  const { refetch } = status;
  const key = actorId === null ? null : scopeKey({ actorId, planId });
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);

  const [reviewState, setReviewState] = useState<Bound<TakenReview> | null>(null);
  const [heldState, setHeldState] = useState<Bound<HeldSend> | null>(null);
  const [lastState, setLastState] = useState<Bound<LastResult> | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [changedKey, setChangedKey] = useState<string | null>(null);
  const [autoReviewed, setAutoReviewed] = useState<string | null>(null);
  const observed = useRef(new Set<string>());
  const autoSent = useRef<string | null>(null);
  const inFlight = useRef(new Set<string>());

  const planData = status.data?.kind === 'plan' ? status.data.plan : null;
  const denied = status.data?.kind === 'denied';
  // A reader who lost the right to see the content gets a 200 without it: what was held is then as unreadable.
  const hidden = denied || (planData !== null && planData.details === null);
  const settled = planData !== null && planData.state !== 'proposed';

  const taken = key !== null && reviewState?.key === key && !hidden && !settled ? reviewState.value : null;
  const review = taken?.review ?? null;
  const reviewDisplay = taken?.display ?? null;
  const heldSend =
    key !== null && heldState?.key === key && !hidden && planData && (planData.state === 'proposed' || planData.state === 'executing') ? heldState.value : null;
  const lastResult =
    key !== null && lastState?.key === key && !(hidden && lastState.value.outcome.kind === 'refused' && lastState.value.outcome.linkClaimConfirmation)
      ? lastState.value
      : null;
  const changed = key !== null && changedKey === key && review !== null;

  // Values are dropped for good, not just hidden, so they cannot reappear when the status becomes readable again.
  if (reviewState && (hidden || settled || (key !== null && reviewState.key !== key))) setReviewState(null);
  if (heldState && (hidden || (key !== null && heldState.key !== key))) setHeldState(null);
  if (hidden && lastState?.value.outcome.kind === 'refused' && lastState.value.outcome.linkClaimConfirmation) setLastState(null);
  if (planData && planData.state !== 'proposed' && planData.state !== 'executing' && heldState) setHeldState(null);

  const executionOutcome = planData && isApplied(planData);
  useEffect(() => {
    if (key === null || !executionOutcome || observed.current.has(key)) return;
    observed.current.add(key);
    invalidateAfterAccessChangeApplied(client);
  }, [client, key, executionOutcome]);

  // Re-read the status; the answer to a write is never written to the cache.
  const reread = useCallback(async () => {
    await refetch();
  }, [refetch]);

  const settle = useCallback(
    async (sentKey: string, op: AccessChangeOp, outcome: AccessChangeRefused | AccessChangeUnknown, send: HeldSend | null, reviewId?: string) => {
      if (keyRef.current !== sentKey) return;
      setLastState({ key: sentKey, value: { op, outcome, ...(reviewId ? { reviewId } : {}) } });
      if (outcome.kind === 'refused') {
        setHeldState(null);
        if (DENIED_STATUSES.includes(outcome.status) || REVIEW_DROPPING_CODES.has(outcome.code)) setReviewState(null);
      } else if (send) {
        setHeldState({ key: sentKey, value: send });
      }
      await reread();
    },
    [reread],
  );

  const reviewMutation = useMutation({
    retry: false,
    mutationFn: async (vars: { scope: Scope }): Promise<Envelope> => {
      try {
        return await readEnvelope(await apiClient['access-change-plans'][':planId'].review.$post({ param: { planId: vars.scope.planId }, json: {} }));
      } catch {
        return { kind: 'unknown', reason: 'transport' };
      }
    },
  });
  const planMutation = useMutation({
    retry: false,
    mutationFn: async (vars: { scope: Scope; op: 'approve' | 'resume'; body: unknown }): Promise<AccessChangePlanOutcome> => {
      const route = apiClient['access-change-plans'][':planId'][vars.op];
      const param = { param: { planId: vars.scope.planId } };
      try {
        // A long execution answers with the running plan before it has finished.
        const response = await route.$post({ ...param, header: { prefer: 'respond-async' }, json: vars.body as never });
        return await readAccessChangePlanOutcome(response);
      } catch {
        return { kind: 'unknown', reason: 'transport' };
      }
    },
  });
  const rejectMutation = useMutation({
    retry: false,
    mutationFn: async (vars: { scope: Scope; digest: string }): Promise<Envelope> => {
      try {
        return await readEnvelope(
          await apiClient['access-change-plans'][':planId'].reject.$post({ param: { planId: vars.scope.planId }, json: { digest: vars.digest } }),
        );
      } catch {
        return { kind: 'unknown', reason: 'transport' };
      }
    },
  });

  /** Take a review and hold it; an answer for another actor or plan is returned but not held. */
  const takeReview = useCallback(
    async (scope: Scope): Promise<TakenReview | AccessChangeRefused | AccessChangeUnknown> => {
      const sentKey = scopeKey(scope);
      setLastState(null);
      setChangedKey(null);
      setReviewing(sentKey);
      try {
        const envelope = await reviewMutation.mutateAsync({ scope });
        if (envelope.kind !== 'ok') {
          await settle(sentKey, 'review', envelope, null);
          return envelope;
        }
        const parsed = AccessChangeReviewSchema.safeParse(envelope.body);
        if (!parsed.success) {
          const unknown: AccessChangeUnknown = { kind: 'unknown', reason: 'schema' };
          await settle(sentKey, 'review', unknown, null);
          return unknown;
        }
        const { reviewId, digest, requiredAcknowledgements, hasChanges, approvable, diff, impact, risk, everyoneRoleId, roleNames, userNames } = parsed.data;
        const result: TakenReview = {
          review: { reviewId, digest, requiredAcknowledgements, fingerprint: reviewFingerprint(parsed.data) },
          display: { hasChanges, approvable, diff, impact, risk, everyoneRoleId, roleNames, userNames },
        };
        if (keyRef.current === sentKey) {
          setReviewState({ key: sentKey, value: result });
          // The review can settle the plan or change what the reader may do, so the status is read again.
          void client.invalidateQueries({ queryKey: accessChangePlanKeys.detail(scope.actorId, scope.planId) });
        }
        return result;
      } finally {
        setReviewing((current) => (current === sentKey ? null : current));
      }
    },
    [client, reviewMutation, settle],
  );

  /** One review or approval at a time per actor and plan; a second call while one runs is `blocked`. */
  const exclusively = useCallback(async <T>(sentKey: string, action: () => Promise<T>): Promise<T | AccessChangeBlocked> => {
    if (inFlight.current.has(sentKey)) return { kind: 'blocked' };
    inFlight.current.add(sentKey);
    try {
      return await action();
    } finally {
      inFlight.current.delete(sentKey);
    }
  }, []);

  const requestReview = useCallback(async (): Promise<{ kind: 'review' } | AccessChangeRefused | AccessChangeUnknown | AccessChangeBlocked> => {
    if (actorId === null || status.data?.kind !== 'plan') return { kind: 'blocked' };
    const scope = { actorId, planId };
    return exclusively(scopeKey(scope), async () => {
      const result = await takeReview(scope);
      return 'review' in result ? { kind: 'review' as const } : result;
    });
  }, [actorId, planId, status.data?.kind, takeReview, exclusively]);

  // One review on arrival. The ref holds only the last key, so switching away and back takes it again.
  const reviewable = planData !== null && planData.state === 'proposed' && planData.capabilities.canReview && planData.details !== null;
  useEffect(() => {
    if (autoSent.current !== null && autoSent.current !== key) {
      autoSent.current = null;
      setAutoReviewed(null);
    }
    if (key === null || !reviewable || autoSent.current === key) return;
    autoSent.current = key;
    setAutoReviewed(key);
    void requestReview();
  }, [key, reviewable, requestReview]);

  const sendPlanOp = useCallback(
    async (op: 'approve' | 'resume', body: unknown, reviewId?: string): Promise<AccessChangePlanOutcome> => {
      const scope = { actorId: actorId as string, planId };
      const sentKey = scopeKey(scope);
      setLastState(null);
      const outcome = await planMutation.mutateAsync({ scope, op, body });
      if (keyRef.current !== sentKey) return outcome;
      if (outcome.kind === 'plan') {
        setHeldState(null);
        await reread();
      } else {
        await settle(sentKey, op, outcome, outcome.kind === 'unknown' ? { op, body } : null, reviewId);
      }
      return outcome;
    },
    [actorId, planId, planMutation, reread, settle],
  );

  const approvalBody = (held: HeldReview, linkClaimConfirmationDigest?: string) => ({
    digest: held.digest,
    reviewId: held.reviewId,
    acknowledgements: held.requiredAcknowledgements,
    ...(linkClaimConfirmationDigest ? { linkClaimConfirmationDigest } : {}),
  });

  /**
   * Re-take the review, then approve it only if it still says what was shown; `changed` means it does not, and the new
   * one is on the screen instead.
   */
  const approve = useCallback(async (): Promise<AccessChangePlanOutcome | AccessChangeRefused | AccessChangeBlocked | { kind: 'changed' }> => {
    if (actorId === null || !planData || !review) return { kind: 'blocked' };
    const scope = { actorId, planId };
    const sentKey = scopeKey(scope);
    return exclusively(sentKey, async () => {
      const shown = review.fingerprint;
      const result = await takeReview(scope);
      if (!('review' in result)) return result;
      if (keyRef.current !== sentKey) return { kind: 'blocked' as const };
      if (result.review.fingerprint !== shown) {
        setChangedKey(sentKey);
        return { kind: 'changed' as const };
      }
      return sendPlanOp('approve', approvalBody(result.review), result.review.reviewId);
    });
  }, [actorId, planData, planId, review, takeReview, sendPlanOp, exclusively]);

  /**
   * The dialog's approval: the link-claim confirmation is bound to the held review's id and digest, so a fresh review
   * would never match it.
   */
  const confirmLinkClaims = useCallback(
    async (linkClaimConfirmationDigest: string): Promise<AccessChangePlanOutcome | AccessChangeBlocked> => {
      if (actorId === null || !planData || !review) return { kind: 'blocked' };
      return exclusively(scopeKey({ actorId, planId }), () => sendPlanOp('approve', approvalBody(review, linkClaimConfirmationDigest), review.reviewId));
    },
    [actorId, planData, planId, review, sendPlanOp, exclusively],
  );

  // The warning an approval drew, while it still belongs to this actor, this plan and this review.
  const linkClaimConfirmation =
    lastResult?.op === 'approve' && lastResult.outcome.kind === 'refused' && review !== null && lastResult.reviewId === review.reviewId
      ? (lastResult.outcome.linkClaimConfirmation ?? null)
      : null;
  const dismissLinkClaimConfirmation = useCallback((): void => {
    setLastState(null);
  }, []);

  const resume = useCallback(async (): Promise<AccessChangePlanOutcome | AccessChangeBlocked> => {
    if (actorId === null || !planData) return { kind: 'blocked' };
    return sendPlanOp('resume', {});
  }, [actorId, planData, sendPlanOp]);

  const resend = useCallback(async (): Promise<AccessChangePlanOutcome | AccessChangeBlocked> => {
    if (actorId === null || !planData || !heldSend) return { kind: 'blocked' };
    return sendPlanOp(heldSend.op, heldSend.body);
  }, [actorId, heldSend, planData, sendPlanOp]);

  const reject = useCallback(async (): Promise<{ kind: 'rejected' } | AccessChangeRefused | AccessChangeUnknown | AccessChangeBlocked> => {
    if (actorId === null || !planData) return { kind: 'blocked' };
    const sentKey = scopeKey({ actorId, planId });
    setLastState(null);
    const envelope = await rejectMutation.mutateAsync({ scope: { actorId, planId }, digest: planData.digest });
    if (envelope.kind === 'ok') {
      if (AccessChangeRejectionSchema.safeParse(envelope.body).success) {
        if (keyRef.current === sentKey) await reread();
        return { kind: 'rejected' };
      }
      const unknown: AccessChangeUnknown = { kind: 'unknown', reason: 'schema' };
      await settle(sentKey, 'reject', unknown, null);
      return unknown;
    }
    await settle(sentKey, 'reject', envelope, null);
    return envelope;
  }, [actorId, planData, planId, reread, rejectMutation, settle]);

  return {
    status,
    review,
    reviewDisplay,
    reviewing: key !== null && reviewing === key,
    autoReviewStarted: key !== null && autoReviewed === key,
    changed,
    heldSend,
    lastResult,
    linkClaimConfirmation,
    dismissLinkClaimConfirmation,
    requestReview,
    approve,
    confirmLinkClaims,
    resume,
    reject,
    resend,
  };
}
