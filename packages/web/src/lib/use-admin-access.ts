'use client';

import type {
  AdminAuthorizationErrorCode,
  AuthorizationSweepCursor,
  AuthorizationSweepReport,
  DestructiveReason,
  ExternalKeyPair,
  ListAuthorizationAuditResponse,
  ListRoleExternalKeysResponse,
  ListRoleMembersResponse,
  ListRolesResponse,
  RecoveryRepairResult,
  RecoveryReport,
  RoleUsageResponse,
  RootPolicy,
  SetExternalKeyRequest,
} from '@crowi/api-contract';
import { keepPreviousData, type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { apiClient } from './api-client';
import { fetchAdminUsers } from './use-admin-users';

/**
 * Role and access administration. Every mutation is an idempotent operation on the server, keyed by the
 * `Idempotency-Key` the caller holds:
 *
 * - the same key resends the same request (to learn how a pending one ended);
 * - any new request — including the one that adds a confirmation after a refusal — gets a new key;
 * - a 202 is "applied, invalidation not accepted yet": it is shown as such, never as a success, and the
 *   success caches are not touched;
 * - a replayed refusal is its code alone, so the screen re-reads what the code is about instead of
 *   treating the code as the whole story.
 */

export const adminRoleKeys = {
  all: ['admin', 'roles'] as const,
  list: (after?: string, limit?: number) => [...adminRoleKeys.all, 'list', after ?? '', limit ?? 100] as const,
  members: (roleId: string, after?: string, limit?: number) => [...adminRoleKeys.all, 'members', roleId, after ?? '', limit ?? 100] as const,
  usage: (roleId: string, after?: string, limit?: number) => [...adminRoleKeys.all, 'usage', roleId, after ?? '', limit ?? 100] as const,
  externalKeys: (roleId: string, after?: string) => [...adminRoleKeys.all, 'external-keys', roleId, after ?? ''] as const,
};

export const adminAccessKeys = {
  all: ['admin', 'access'] as const,
  rootPolicy: () => [...adminAccessKeys.all, 'root-policy'] as const,
  audit: (after?: string, roleId?: string) => [...adminAccessKeys.all, 'audit', after ?? '', roleId ?? ''] as const,
  recovery: () => [...adminAccessKeys.all, 'recovery'] as const,
  repair: (operationId: string) => [...adminAccessKeys.all, 'repair', operationId] as const,
};

/** A fresh idempotency key for a new request. */
export const newIdempotencyKey = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export type AdminFailureDetails = {
  policies?: { policyId: string; anchorPageId: string | null; level?: string }[];
  members?: boolean;
  digest?: string;
  reason?: string;
  integrityCode?: string;
  bindingErrors?: { index: number; code: string }[];
  provider?: string;
  providers?: string[];
  memberCount?: number;
  managesPolicy?: boolean;
  linkClaimantCount?: number | null;
  linkShareRevoked?: boolean | null;
};

/** What one admin mutation came back as. */
export type AdminMutationOutcome<T = Record<string, unknown>> =
  | { kind: 'succeeded'; body: T }
  | { kind: 'pending'; operationId: string }
  /** This same request (same key) is still being processed. */
  | { kind: 'in-progress'; operationId?: string; retryAt?: string }
  | { kind: 'failed'; code: AdminAuthorizationErrorCode | string; status: number; details?: AdminFailureDetails; codeOnly: boolean }
  /** No response arrived: the server may or may not have taken the request. */
  | { kind: 'unknown' };

export class AdminAccessReadError extends Error {
  readonly code?: string;
  constructor(code: string | undefined, message: string) {
    super(message);
    this.name = 'AdminAccessReadError';
    this.code = code;
  }
}

type WireResponse = { status: number; json: () => Promise<unknown> };

const readJson = async (response: WireResponse): Promise<Record<string, unknown>> => {
  try {
    const body = await response.json();
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

async function readOrThrow<T>(response: WireResponse): Promise<T> {
  const body = await readJson(response);
  if (response.status === 200) return body as T;
  const error = (body.error ?? {}) as { code?: string; message?: string };
  throw new AdminAccessReadError(error.code, error.message ?? `Request failed (${response.status})`);
}

/** Turn a mutation response into its outcome. A refusal without details is a replayed refusal: its code is all there is. */
export async function readMutationOutcome<T>(response: WireResponse): Promise<AdminMutationOutcome<T>> {
  const body = await readJson(response);
  if (response.status === 200 || response.status === 201) return { kind: 'succeeded', body: body as T };
  if (response.status === 202) return { kind: 'pending', operationId: String(body.operationId ?? '') };
  const error = (body.error ?? {}) as { code?: string; operationId?: string; retryAt?: string; details?: AdminFailureDetails };
  // Only this same request still running carries a retry time; a refusal because another pending change holds
  // the item is a stored failure of this request, and says so under the same code.
  if (error.code === 'AUTHORIZATION_OPERATION_IN_PROGRESS' && error.retryAt)
    return { kind: 'in-progress', operationId: error.operationId, retryAt: error.retryAt };
  return { kind: 'failed', code: error.code ?? 'INTERNAL_ERROR', status: response.status, details: error.details, codeOnly: error.details === undefined };
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

const pageQuery = (params: { after?: string; limit?: number }) => ({ after: params.after, limit: params.limit?.toString() }) as never;

/** The API's page-size ceiling: one read lists every Role a wiki of this size has. */
export const ADMIN_ROLE_LIST_LIMIT = 200;

export function useAdminRoles(params: { after?: string; limit?: number } = {}, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: adminRoleKeys.list(params.after, params.limit),
    enabled: opts.enabled ?? true,
    queryFn: async () => readOrThrow<ListRolesResponse>(await apiClient.admin.roles.$get({ query: pageQuery(params) })),
    placeholderData: keepPreviousData,
  });
}

export function useAdminRoleMembers(roleId: string | null, params: { after?: string; limit?: number } = {}) {
  return useQuery({
    queryKey: adminRoleKeys.members(roleId ?? '', params.after, params.limit),
    enabled: roleId !== null,
    queryFn: async () =>
      readOrThrow<ListRoleMembersResponse>(
        await apiClient.admin.roles[':id'].members.$get({
          param: { id: roleId as string },
          query: pageQuery(params),
        }),
      ),
  });
}

export function useAdminRoleUsage(roleId: string | null, params: { after?: string; limit?: number } = {}) {
  return useQuery({
    queryKey: adminRoleKeys.usage(roleId ?? '', params.after, params.limit),
    enabled: roleId !== null,
    queryFn: async () =>
      readOrThrow<RoleUsageResponse>(
        await apiClient.admin.roles[':id'].usage.$get({
          param: { id: roleId as string },
          query: pageQuery(params),
        }),
      ),
  });
}

export function useAdminRoleExternalKeys(roleId: string, params: { after?: string } = {}) {
  return useQuery({
    queryKey: adminRoleKeys.externalKeys(roleId, params.after),
    queryFn: async () =>
      readOrThrow<ListRoleExternalKeysResponse>(await apiClient.admin.roles[':id']['external-keys'].$get({ param: { id: roleId }, query: pageQuery(params) })),
  });
}

export function useAdminRootPolicy() {
  return useQuery({
    queryKey: adminAccessKeys.rootPolicy(),
    queryFn: async () => readOrThrow<RootPolicy>(await apiClient.admin.access['root-policy'].$get()),
  });
}

export function useAdminAuditEvents(params: { after?: string; roleId?: string } = {}) {
  return useQuery({
    queryKey: adminAccessKeys.audit(params.after, params.roleId),
    queryFn: async () =>
      readOrThrow<ListAuthorizationAuditResponse>(await apiClient.admin.access.audit.$get({ query: { after: params.after, roleId: params.roleId } as never })),
    placeholderData: keepPreviousData,
  });
}

export function useAdminRecovery() {
  return useQuery({
    queryKey: adminAccessKeys.recovery(),
    queryFn: async () => readOrThrow<RecoveryReport>(await apiClient.admin.access.recovery.$get()),
  });
}

/**
 * A recovery repair's stored result by its operation id. 202 is a result too — the repair is pending, with its code —
 * so both are data, never an error. Repairs themselves run only from the maintenance CLI.
 */
async function readRepairResult(response: WireResponse): Promise<RecoveryRepairResult> {
  const body = await readJson(response);
  if (response.status === 200 || response.status === 202) return body as unknown as RecoveryRepairResult;
  const error = (body.error ?? {}) as { code?: string; message?: string };
  throw new AdminAccessReadError(error.code, error.message ?? `Request failed (${response.status})`);
}

export function useRecoveryRepairResult(operationId: string | null) {
  return useQuery({
    queryKey: adminAccessKeys.repair(operationId ?? ''),
    enabled: operationId !== null,
    queryFn: async () =>
      readRepairResult(await apiClient.admin.access.recovery.operations[':operationId'].$get({ param: { operationId: operationId as string } })),
  });
}

/**
 * Retry the audit and invalidation a repair still owes for the result it already stored. The body is always the empty
 * object: no command, mode or confirmation is ever sent from here. The listing, the audit and the repair's own result
 * are re-read afterwards, whether it finished or is still pending.
 */
export function useResumeRecoveryRepair() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (operationId: string) =>
      readRepairResult(await apiClient.admin.access.recovery.operations[':operationId'].resume.$post({ param: { operationId }, json: {} })),
    onSuccess: (result, operationId) => {
      client.setQueryData(adminAccessKeys.repair(operationId), result);
      void client.invalidateQueries({ queryKey: adminAccessKeys.recovery() });
      void client.invalidateQueries({ queryKey: adminAccessKeys.audit() });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------------------------

export type AdminAuthorizationRequest =
  | { kind: 'role.create'; body: { displayName: string; description?: string; color?: string | null; order?: number } }
  | {
      kind: 'role.update';
      roleId: string;
      body: { displayName?: string; expectedNormalizedName?: string; description?: string; color?: string | null; order?: number };
    }
  | { kind: 'role.delete'; roleId: string }
  | { kind: 'member.add'; roleId: string; userId: string }
  | { kind: 'member.remove'; roleId: string; userId: string; confirmDestructive?: boolean; confirmationDigest?: string }
  | { kind: 'external-key.set'; roleId: string; pair: ExternalKeyPair; label?: string; confirmation?: SetExternalKeyRequest['confirmation'] }
  | { kind: 'external-key.unset'; roleId: string; pair: ExternalKeyPair }
  | { kind: 'external-key.label'; roleId: string; pair: ExternalKeyPair; label: string | null }
  | {
      kind: 'root-policy.replace';
      body: {
        expectedRevision: string | null;
        bindings: { principalType: string; principalId: string; level: string }[];
        confirmDestructive?: boolean;
        confirmationDigest?: string;
        confirmationReason?: DestructiveReason;
      };
    };

async function send(request: AdminAuthorizationRequest, idempotencyKey: string): Promise<WireResponse> {
  const header = { 'idempotency-key': idempotencyKey };
  const roles = apiClient.admin.roles;
  switch (request.kind) {
    case 'role.create':
      return roles.$post({ json: request.body, header });
    case 'role.update':
      return roles[':id'].$put({ param: { id: request.roleId }, json: request.body, header });
    case 'role.delete':
      return roles[':id'].$delete({ param: { id: request.roleId }, header });
    case 'member.add':
      return roles[':id'].members.$post({ param: { id: request.roleId }, json: { userId: request.userId }, header });
    case 'member.remove':
      return roles[':id'].members[':userId'].$delete({
        param: { id: request.roleId, userId: request.userId },
        json: {
          ...(request.confirmDestructive !== undefined ? { confirmDestructive: request.confirmDestructive } : {}),
          ...(request.confirmationDigest !== undefined ? { confirmationDigest: request.confirmationDigest } : {}),
        },
        header,
      });
    case 'external-key.set':
      return roles[':id']['external-key'].$put({
        param: { id: request.roleId },
        json: {
          ...request.pair,
          ...(request.label !== undefined ? { label: request.label } : {}),
          ...(request.confirmation !== undefined ? { confirmation: request.confirmation } : {}),
        },
        header,
      });
    case 'external-key.unset':
      return roles[':id']['external-key'].$delete({ param: { id: request.roleId }, json: request.pair, header });
    case 'external-key.label':
      return roles[':id']['external-key'].$patch({ param: { id: request.roleId }, json: { ...request.pair, label: request.label }, header });
    case 'root-policy.replace':
      return apiClient.admin.access['root-policy'].$put({ json: request.body, header });
  }
}

/** Re-read what a request's outcome is about. A pending change does not refresh the success caches; its reads can be reloaded by hand. */
function invalidateFor(client: QueryClient, request: AdminAuthorizationRequest): void {
  if (request.kind === 'root-policy.replace') {
    void client.invalidateQueries({ queryKey: adminAccessKeys.rootPolicy() });
  } else {
    void client.invalidateQueries({ queryKey: adminRoleKeys.all });
  }
  void client.invalidateQueries({ queryKey: adminAccessKeys.audit() });
}

/**
 * Send one admin mutation under the key the caller holds. The success caches are refreshed on a success or a
 * refusal (the refusal may be about state that moved on), never on a 202.
 */
export function useAdminAuthorizationMutation() {
  const client = useQueryClient();
  return useMutation({
    /** `silent` leaves the re-read to the caller, which sends a batch and re-reads once after it. */
    mutationFn: async ({ request, idempotencyKey }: { request: AdminAuthorizationRequest; idempotencyKey: string; silent?: boolean }) =>
      readMutationOutcome<Record<string, unknown>>(await send(request, idempotencyKey)),
    onSuccess: (outcome, { request, silent }) => {
      if (!silent && (outcome.kind === 'succeeded' || outcome.kind === 'failed')) invalidateFor(client, request);
    },
  });
}

export function useAdminSweep() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { cursor?: AuthorizationSweepCursor | null; batchSize?: number }) => {
      const response = await apiClient.admin.access.recovery.sweep.$post({
        json: { ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.batchSize !== undefined ? { batchSize: input.batchSize } : {}) },
      });
      return readOrThrow<AuthorizationSweepReport>(response);
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminAccessKeys.all });
      void client.invalidateQueries({ queryKey: adminRoleKeys.all });
    },
  });
}

/**
 * Look a user up in the admin user list by id: every page of the unfiltered list, 100 at a time. The id is
 * matched against the rows, never searched for as text. Not finding it is "not in the list right now" — a
 * concurrent change can make that wrong, so it is shown as such and never blocks a removal.
 */
export async function recheckUserInAdminList(userId: string): Promise<{ found: true; status: number | undefined } | { found: false }> {
  let page = 1;
  for (;;) {
    const body = await fetchAdminUsers({ page, limit: 100 });
    const hit = body.users.find((user) => user._id === userId);
    if (hit) return { found: true, status: hit.status };
    if (!body.pager.next) return { found: false };
    page = body.pager.next;
  }
}

/** A request whose outcome is not final yet, under the key a status check resends. `outcome` is null while it is in flight. */
export type HeldAdminOperation = { key: string; request: AdminAuthorizationRequest; outcome: AdminMutationOutcome | null };

/**
 * Whether an outcome ends what its key can tell: a success, or a refusal. A 5xx or no response at all says
 * nothing about whether the server applied the request, so its key is kept for a status check.
 */
const isFinal = (outcome: AdminMutationOutcome): boolean => outcome.kind === 'succeeded' || (outcome.kind === 'failed' && outcome.status < 500);

/**
 * Hold the idempotency key of every request whose outcome is not final. A key is held from before its request
 * is sent and let go only when its own resend comes back final — another request's outcome never replaces or
 * drops it. A new action always starts a new key; only a status check resends a held one.
 */
export function useAdminOperationRunner() {
  const client = useQueryClient();
  const mutation = useAdminAuthorizationMutation();
  const [held, setHeld] = useState<HeldAdminOperation[]>([]);
  const [latest, setLatest] = useState<{ key: string; outcome: AdminMutationOutcome } | null>(null);

  const dispatch = useCallback(
    async (request: AdminAuthorizationRequest, key: string, silent = false): Promise<AdminMutationOutcome> => {
      setHeld((prev) => (prev.some((entry) => entry.key === key) ? prev : [...prev, { key, request, outcome: null }]));
      let result: AdminMutationOutcome;
      try {
        result = await mutation.mutateAsync({ request, idempotencyKey: key, silent });
      } catch {
        result = { kind: 'unknown' };
      }
      setLatest({ key, outcome: result });
      setHeld((prev) =>
        isFinal(result) ? prev.filter((entry) => entry.key !== key) : prev.map((entry) => (entry.key === key ? { ...entry, outcome: result } : entry)),
      );
      return result;
    },
    [mutation],
  );

  /** With `silent`, what the request changed is not re-read; the caller calls `invalidate` once after its batch. */
  const run = useCallback(
    (request: AdminAuthorizationRequest, options: { silent?: boolean } = {}) => dispatch(request, newIdempotencyKey(), options.silent),
    [dispatch],
  );
  const invalidate = useCallback((request: AdminAuthorizationRequest) => invalidateFor(client, request), [client]);
  /** Resend a held request under its key. The request comes back with its outcome so the screen can follow up on it as it would on a first answer. */
  const recheck = useCallback(
    async (key: string): Promise<{ request: AdminAuthorizationRequest; outcome: AdminMutationOutcome } | null> => {
      const entry = held.find((candidate) => candidate.key === key);
      return entry ? { request: entry.request, outcome: await dispatch(entry.request, entry.key) } : null;
    },
    [dispatch, held],
  );
  const clear = useCallback(() => setLatest(null), []);
  /** Let go of held requests that no longer mean anything, such as changes to a Role that has since been deleted. */
  const drop = useCallback((match: (request: AdminAuthorizationRequest) => boolean) => setHeld((prev) => prev.filter((entry) => !match(entry.request))), []);

  return { run, invalidate, recheck, clear, drop, outcome: latest?.outcome ?? null, latestKey: latest?.key ?? null, held, isPending: mutation.isPending };
}
