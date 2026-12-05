/** The permission-change plan a Role or membership operation executed: who proposed and approved it, and with which credential. */
export interface AuthorizationAuditProposal {
  planId: string;
  digest: string;
  proposerId: string;
  approverId: string;
  credentialKind: 'web' | 'pat' | 'oauth';
  clientId?: string;
  tokenId?: string;
}

const PROPOSAL_KEYS = ['planId', 'digest', 'proposerId', 'approverId', 'credentialKind', 'clientId', 'tokenId'] as const;
const HEX_ID = /^[0-9a-f]{24}$/;
const PLAN_DIGEST = /^[0-9a-f]{64}$/;

/** A proposal block is exactly these keys, with ids as lowercase hex: never a token, a hash or a cookie. */
export function isAuthorizationAuditProposal(value: unknown): value is AuthorizationAuditProposal {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !(PROPOSAL_KEYS as readonly string[]).includes(key))) return false;
  const hexId = (v: unknown) => typeof v === 'string' && HEX_ID.test(v);
  if (!hexId(record.planId) || !hexId(record.proposerId) || !hexId(record.approverId)) return false;
  if (typeof record.digest !== 'string' || !PLAN_DIGEST.test(record.digest)) return false;
  if (record.credentialKind !== 'web' && record.credentialKind !== 'pat' && record.credentialKind !== 'oauth') return false;
  if (record.clientId !== undefined && (typeof record.clientId !== 'string' || record.clientId.length === 0 || record.clientId.length > 256)) return false;
  if (record.tokenId !== undefined && !hexId(record.tokenId)) return false;
  return true;
}
