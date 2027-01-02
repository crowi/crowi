/**
 * Administrator policy for external (CIMD) OAuth clients (RFC-0022 §9).
 *
 * Stored as one Config row and read from the database on every call: a change
 * saved on one replica applies to the next request on all of them. The
 * in-process config snapshot (`crowi.getConfig()`) is never used here.
 */
import crypto from 'node:crypto';

import { EXTERNAL_SCOPE_CHOICES, type Scope } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';

const debug = Debug('crowi:service:external-oauth-policy');

export type ExternalOAuthScopeCap = 'read' | 'read_write';

export interface ExternalOAuthPolicy {
  enabled: boolean;
  allowedHosts: string[];
  scopeCap: ExternalOAuthScopeCap;
}

export const EXTERNAL_OAUTH_POLICY_KEY = 'mcp:externalOAuthPolicy';

export const DEFAULT_EXTERNAL_OAUTH_POLICY: ExternalOAuthPolicy = { enabled: false, allowedHosts: [], scopeCap: 'read_write' };

const MAX_ALLOWED_HOSTS = 100;
const MAX_HOSTNAME_LENGTH = 253;
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class ExternalOAuthPolicyValidationError extends Error {
  constructor(
    readonly field: 'enabled' | 'allowedHosts' | 'scopeCap',
    message: string,
  ) {
    super(message);
    this.name = 'ExternalOAuthPolicyValidationError';
  }
}

/** The policy was changed after the caller read it. */
export class ExternalOAuthPolicyChangedError extends Error {
  constructor() {
    super('The external client policy changed after it was read');
    this.name = 'ExternalOAuthPolicyChangedError';
  }
}

/** Identifies the content of a policy. */
export const externalOAuthPolicyRevision = ({ enabled, allowedHosts, scopeCap }: ExternalOAuthPolicy): string =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([enabled, allowedHosts, scopeCap]))
    .digest('hex');

/** Whether `policy` lets a client on `host` connect. */
export const isHostAllowed = (policy: ExternalOAuthPolicy, host: string | null): boolean =>
  policy.enabled && host !== null && policy.allowedHosts.includes(host);

const isScopeCap = (value: unknown): value is ExternalOAuthScopeCap => value === 'read' || value === 'read_write';

/** What a stored row that cannot be understood reads as. */
const closedPolicy = (): ExternalOAuthPolicy => ({ enabled: false, allowedHosts: [], scopeCap: 'read' });

const parseStoredPolicy = (raw: string): ExternalOAuthPolicy | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { enabled, allowedHosts, scopeCap } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || !isScopeCap(scopeCap)) return null;
  if (!Array.isArray(allowedHosts) || !allowedHosts.every((host): host is string => typeof host === 'string')) return null;
  return { enabled, allowedHosts, scopeCap };
};

export async function readExternalOAuthPolicy(crowi: Crowi): Promise<ExternalOAuthPolicy> {
  const row = await crowi.model('Config').findOne({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY }).exec();
  if (!row) return { ...DEFAULT_EXTERNAL_OAUTH_POLICY, allowedHosts: [] };
  const policy = parseStoredPolicy(row.value);
  if (policy === null) {
    debug('stored value of %s is malformed; external clients are closed', EXTERNAL_OAUTH_POLICY_KEY);
    return closedPolicy();
  }
  return policy;
}

/** A DNS hostname with at least one dot; no port, path, wildcard or IP literal. */
const normalizeHost = (raw: unknown): string => {
  const host = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const labels = host.split('.');
  if (
    host.length > MAX_HOSTNAME_LENGTH ||
    labels.length < 2 ||
    !labels.every((label) => HOSTNAME_LABEL.test(label)) ||
    /^\d+$/.test(labels[labels.length - 1])
  ) {
    throw new ExternalOAuthPolicyValidationError('allowedHosts', 'Each allowed host must be a DNS hostname');
  }
  return host;
};

/** Replaces the policy. With `expectedRevision`, refuses when the stored policy is no longer the one it names. */
export async function saveExternalOAuthPolicy(crowi: Crowi, input: ExternalOAuthPolicy, expectedRevision?: string): Promise<ExternalOAuthPolicy> {
  if (typeof input.enabled !== 'boolean') {
    throw new ExternalOAuthPolicyValidationError('enabled', 'enabled must be a boolean');
  }
  if (!Array.isArray(input.allowedHosts) || input.allowedHosts.length > MAX_ALLOWED_HOSTS) {
    throw new ExternalOAuthPolicyValidationError('allowedHosts', `allowedHosts must be a list of at most ${MAX_ALLOWED_HOSTS} hosts`);
  }
  if (!isScopeCap(input.scopeCap)) {
    throw new ExternalOAuthPolicyValidationError('scopeCap', "scopeCap must be 'read' or 'read_write'");
  }
  const normalized: ExternalOAuthPolicy = {
    enabled: input.enabled,
    allowedHosts: [...new Set(input.allowedHosts.map(normalizeHost))],
    scopeCap: input.scopeCap,
  };
  if (expectedRevision !== undefined && externalOAuthPolicyRevision(await readExternalOAuthPolicy(crowi)) !== expectedRevision) {
    throw new ExternalOAuthPolicyChangedError();
  }
  await crowi.getConfigService().saveConfigValue('crowi', EXTERNAL_OAUTH_POLICY_KEY, normalized);
  return normalized;
}

/** The widest set of scopes an external client can ever hold. */
export const EXTERNAL_CLIENT_SCOPES: readonly Scope[] = EXTERNAL_SCOPE_CHOICES.read_write;

/**
 * The external scopes among `declared`. Adding files is part of writing pages for these clients, one choice on the
 * consent screen, so it always comes with `pages:write` and never alone, also for a client recorded before it existed.
 */
export function externalScopesOf(declared: Iterable<string>): Scope[] {
  const names = new Set(declared);
  return EXTERNAL_CLIENT_SCOPES.filter((scope) => names.has(scope === 'attachments:write' ? 'pages:write' : scope));
}

/** The scopes an external client may hold under `policy`. */
export function permittedExternalScopes(policy: ExternalOAuthPolicy): readonly Scope[] {
  return policy.scopeCap === 'read' ? EXTERNAL_SCOPE_CHOICES.read : EXTERNAL_SCOPE_CHOICES.read_write;
}

export async function readPermittedExternalScopes(crowi: Crowi): Promise<readonly Scope[]> {
  return permittedExternalScopes(await readExternalOAuthPolicy(crowi));
}
