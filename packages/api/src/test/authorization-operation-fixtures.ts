/**
 * Fixtures for the authorization operation service and Page transition tests: begin inputs, recording
 * ports (audit, invalidation, pointer final) and a dispatcher wired with them.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PointerFinal } from 'src/service/page-access/authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationPorts,
  type AuthorizationOperationResumerMap,
  type BeginAuthorizationOperationInput,
  type BeginAuthorizationOperationResult,
  createAuthorizationOperationDispatcher,
  createDefaultAuthorizationPorts,
} from 'src/service/page-access/authorization-operations';
import { hexOf, newId } from './authorization-fixtures';

export const FINGERPRINT = 'f'.repeat(64);

/** A fingerprint that differs per label, for the "different request under the same key" cases. */
export const fingerprintOf = (label: string): string =>
  label
    .padEnd(64, '0')
    .slice(0, 64)
    .replace(/[^0-9a-f]/g, '0');

export interface IntentOverrides {
  audit?: Record<string, unknown> | null;
  invalidation?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A well-formed common intent (audit descriptor + invalidation target) plus whatever kind-specific parts a test adds. */
export const intentWith = (over: IntentOverrides = {}): Record<string, unknown> => ({
  audit: { action: 'test-mutation' },
  invalidation: { kind: 'actor', userId: hexOf(newId()) },
  ...over,
});

export type Created = Extract<BeginAuthorizationOperationResult, { kind: 'created' }>;

/** Narrow a begin result to `created`, failing the test with the kind it got otherwise. */
export const created = (result: BeginAuthorizationOperationResult): Created => {
  if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`);
  return result;
};

export const beginInput = (over: Partial<BeginAuthorizationOperationInput> = {}): BeginAuthorizationOperationInput => ({
  kind: 'membership-change',
  actorKey: `user:${hexOf(newId())}`,
  command: 'add-member',
  idempotencyKey: `key-${hexOf(newId())}`,
  requestFingerprint: FINGERPRINT,
  intent: intentWith(),
  owner: 'owner-a',
  ...over,
});

export interface RecordingPorts {
  ports: AuthorizationOperationPorts;
  /** Audit rows keyed by operation id: an idempotent appender, so a replay converges on one row. */
  audits: Map<string, unknown>;
  auditCalls: unknown[];
  publications: unknown[];
  /** Fail the next `n` invalidation publications. */
  failInvalidations(n: number): void;
  /** Fail the next `n` audit appends. */
  failAudits(n: number): void;
  /** What the pointer resolver answers for a Page (absent: unavailable). */
  setPointerFinal(pageId: Types.ObjectId, final: PointerFinal | null): void;
  setHierarchyFinal(pageId: Types.ObjectId, final: { path: string; status: string | null } | null): void;
  resolverCalls: string[];
}

/** Ports that record what they were asked and can be told to fail, in place of the fail-closed defaults. */
export function createRecordingPorts(): RecordingPorts {
  const audits = new Map<string, unknown>();
  const auditCalls: unknown[] = [];
  const publications: unknown[] = [];
  const pointers = new Map<string, PointerFinal>();
  const hierarchies = new Map<string, { path: string; status: string | null }>();
  const resolverCalls: string[] = [];
  let invalidationFailures = 0;
  let auditFailures = 0;

  const ports: AuthorizationOperationPorts = {
    async pointerFinalResolver(_crowi, page) {
      resolverCalls.push(hexOf(page._id));
      return pointers.get(hexOf(page._id)) ?? { kind: 'unavailable' };
    },
    async hierarchyFinalResolver(_crowi, page) {
      return hierarchies.get(hexOf(page._id)) ?? { kind: 'unavailable' };
    },
    async auditAppender(_crowi, descriptor) {
      auditCalls.push(descriptor);
      if (auditFailures > 0) {
        auditFailures -= 1;
        throw new Error('audit unavailable');
      }
      const operationId = (descriptor as { operationId: string }).operationId;
      if (!audits.has(operationId)) audits.set(operationId, descriptor);
    },
    async invalidationPublisher(_crowi, target) {
      if (invalidationFailures > 0) {
        invalidationFailures -= 1;
        throw new Error('publish unavailable');
      }
      publications.push(target);
    },
  };

  return {
    ports,
    audits,
    auditCalls,
    publications,
    resolverCalls,
    failInvalidations: (n) => {
      invalidationFailures = n;
    },
    failAudits: (n) => {
      auditFailures = n;
    },
    setPointerFinal: (pageId, final) => {
      if (final) pointers.set(hexOf(pageId), final);
      else pointers.delete(hexOf(pageId));
    },
    setHierarchyFinal: (pageId, final) => {
      if (final) hierarchies.set(hexOf(pageId), final);
      else hierarchies.delete(hexOf(pageId));
    },
  };
}

export const dispatcherWith = (
  crowi: Crowi,
  resumers: Partial<AuthorizationOperationResumerMap> = {},
  ports: Partial<AuthorizationOperationPorts> = createDefaultAuthorizationPorts(),
): AuthorizationOperationDispatcher => createAuthorizationOperationDispatcher(crowi, { resumers, ports });

/** Force the lease of an operation to have expired `ms` ago, as the database sees it. */
export async function expireLease(
  operations: { updateOne: (filter: unknown, update: unknown) => Promise<unknown> },
  id: Types.ObjectId,
  ms = 1000,
): Promise<void> {
  await operations.updateOne({ _id: id }, { $set: { 'lease.until': new Date(Date.now() - ms) } });
}
