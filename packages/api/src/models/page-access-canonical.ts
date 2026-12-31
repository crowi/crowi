import type { Types } from 'mongoose';
import { sha256Hex } from './authorization-model-support';
import type { PagePermissionLevel } from './page-permission-level';

/**
 * The branded binding types and the one canonical serialization every producer,
 * validator and read-back verifier shares. Keeping a single implementation here is
 * what lets an independent golden vector catch a canonicalizer bug that would
 * otherwise be invisible to both sides of a producer/verifier pair.
 */

export type LowercaseObjectIdHex = string & { readonly __brand: 'LowercaseObjectIdHex' };
/**
 * A marker in a policy head's principal summary, never a binding: the head's stored bindings are its one user binding,
 * and what decides is the root's current bindings with that user added at `manage`.
 */
export const FOLLOWS_DEFAULT_KEY = 'followsDefault';

export type PrincipalKey = `role:${LowercaseObjectIdHex}` | `user:${LowercaseObjectIdHex}` | 'linkClaimant' | typeof FOLLOWS_DEFAULT_KEY;

export type CanonicalPageAccessBinding =
  | { principalType: 'role'; principalId: LowercaseObjectIdHex; level: Exclude<PagePermissionLevel, 'none'> }
  | { principalType: 'user'; principalId: LowercaseObjectIdHex; level: PagePermissionLevel }
  | { principalType: 'linkClaimant'; principalId: '*'; level: Exclude<PagePermissionLevel, 'none'> };

export type ValidatedPageAccessBindings = readonly CanonicalPageAccessBinding[] & { readonly __brand: 'ValidatedPageAccessBindings' };
export type CanonicalBindingDigest = string & { readonly __brand: 'CanonicalBindingDigest' };

export const OBJECT_ID_HEX_PATTERN = /^[0-9a-f]{24}$/;

export const isLowercaseObjectIdHex = (value: unknown): value is LowercaseObjectIdHex => typeof value === 'string' && OBJECT_ID_HEX_PATTERN.test(value);

/** The one spelling of an ObjectId inside principal keys, digest inputs and lookup maps. */
export const objectIdHex = (id: Types.ObjectId): string => id.toHexString().toLowerCase();

export function principalKeyOf(binding: { principalType: CanonicalPageAccessBinding['principalType']; principalId: string }): PrincipalKey {
  return (binding.principalType === 'linkClaimant' ? 'linkClaimant' : `${binding.principalType}:${binding.principalId}`) as PrincipalKey;
}

/** Plain code-unit ordering: deterministic across locales, unlike `localeCompare`. */
export const comparePrincipalKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface CanonicalizedBindings {
  sorted: readonly CanonicalPageAccessBinding[];
  principalKeys: readonly PrincipalKey[];
  bytes: Uint8Array;
  digest: CanonicalBindingDigest;
}

/**
 * Sort by canonical principal key and serialize each binding as a
 * `[principalType, lowercaseHexOrStar, level]` tuple in whitespace-free UTF-8 JSON.
 * The SHA-256 of those bytes is the manifest digest and the sorted keys are the
 * policy's `headPrincipals`, so the same set of bindings yields the same bytes,
 * digest and head whatever order it arrived in. `followsDefault` adds its marker to the keys only, never to the bytes,
 * so a build that does not know the marker still verifies the snapshot.
 */
export function canonicalizeBindings(bindings: readonly CanonicalPageAccessBinding[], options: { followsDefault?: boolean } = {}): CanonicalizedBindings {
  const sorted = [...bindings].sort((a, b) => comparePrincipalKeys(principalKeyOf(a), principalKeyOf(b)));
  const bytes = new TextEncoder().encode(JSON.stringify(sorted.map((b) => [b.principalType, b.principalId, b.level])));
  return {
    sorted,
    principalKeys: options.followsDefault ? [FOLLOWS_DEFAULT_KEY, ...sorted.map(principalKeyOf)] : sorted.map(principalKeyOf),
    bytes,
    digest: sha256Hex(bytes) as CanonicalBindingDigest,
  };
}
