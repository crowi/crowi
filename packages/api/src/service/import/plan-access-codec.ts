/**
 * The strict shape of the page access contribution of an import plan and the internal agreements of its lists, plus the
 * check that needs the sealed bundle's diagnostics. Nothing here reads the target or recomputes access.
 */
import { canonicalJson, type Digest, type JsonValue, sha256Hex, type ValidationDiagnosticSummary } from '@crowi/import-contract';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { compareLevel } from 'src/models/page-permission-level';
import { z } from 'zod';
import type { AccessKind } from './access-types';
import { type AccessDecision, type AccessDetails, type AccessDiagnostic, REASON_ORDER } from './plan-access-types';
import { compareUtf8, groupBy, sameStrings } from './plan-allocation';
import {
  type AccessContribution,
  AccessContributionSchema,
  bundleRef,
  count,
  diagnosticIds,
  digest,
  IMPORT_PLAN_LIMITS,
  PlanRefSchema,
  permissionLevel,
  TargetIdSchema,
  targetIds,
  text,
} from './plan-types';

/** The digest of the canonical bytes of a value within the plan's bounds. */
export const accessDigest = (value: unknown): Digest =>
  sha256Hex(canonicalJson(value as JsonValue, IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes));

export const decisionScopeDigest = (bundleDigest: Digest, decision: Omit<AccessDecision, 'scopeDigest'>): Digest => {
  const { page, kind, choice, subjects, diagnosticIds } = decision;
  return accessDigest([bundleDigest, 'access', page, kind, [choice, subjects, diagnosticIds]]);
};

/** The diagnostics the access decisions settle, as the details list them. */
export const accessDiagnostics = (requiredDecisions: readonly ValidationDiagnosticSummary[]): AccessDiagnostic[] =>
  requiredDecisions
    .flatMap(({ id, subject, scope, sourceRef }): AccessDiagnostic[] =>
      subject === 'permission' || subject === 'history-access' ? [{ id, subject, scope, sourceRef: (sourceRef ?? null) as AccessDiagnostic['sourceRef'] }] : [],
    )
    .sort((a, b) => compareUtf8(a.id, b.id));

export const LEVEL_CODES = { none: 'n', read: 'r', comment: 'c', edit: 'e', manage: 'm' } as const;

const positive = z.enum(['read', 'comment', 'edit', 'manage']);
const page = bundleRef('page');
const subject = bundleRef('page', 'attachment', 'revision');
const kind = z.enum(['unknownPages', 'publicPages', 'differentFiles', 'differentHistory', 'cannotExpress']);

const readerSet = z.strictObject({
  everyone: positive.optional(),
  roles: z.array(z.strictObject({ id: TargetIdSchema, level: positive })).optional(),
});

const decisionChoice = z.union([readerSet, z.enum(['use-recorded-access', 'like-page', 'narrow-page', 'current-only', 'allow-when-activated'])]);

const binding = z.union([
  z.strictObject({ principalType: z.literal('role'), principalId: TargetIdSchema, level: positive }),
  z.strictObject({ principalType: z.literal('user'), principalId: TargetIdSchema, level: permissionLevel }),
  z.strictObject({ principalType: z.literal('linkClaimant'), principalId: z.literal('*'), level: positive }),
]);

const roleFact = z.strictObject({
  roleId: TargetIdSchema,
  name: text,
  stateRevision: TargetIdSchema.nullable(),
  membership: z.enum(['implicit-all', 'explicit']),
  protected: z.boolean(),
});

const existingPage = z.strictObject({
  pageId: TargetIdSchema,
  path: text,
  status: z.enum(['published', 'deleted', 'wip', 'deprecated', 'draft']).nullable(),
  creatorId: TargetIdSchema.nullable(),
});

const facts = z.strictObject({
  actors: z.array(
    z.strictObject({
      userId: TargetIdSchema,
      name: text,
      status: z.number().int(),
      generation: count,
      roleIds: targetIds,
      claimPageIds: targetIds,
    }),
  ),
  roles: z.array(roleFact),
  stewardStateUserIds: targetIds,
  existingScopes: z.array(
    z.strictObject({
      policy: z.strictObject({
        policyId: TargetIdSchema,
        headRevision: TargetIdSchema,
        authorizationEpoch: z.number().int(),
        anchorPageId: TargetIdSchema.nullable(),
        digest,
        bindings: z.array(binding),
      }),
      anchorPath: text,
      roleIds: targetIds,
      pages: z.array(existingPage.extend({ homeOwnerId: TargetIdSchema.optional() })),
    }),
  ),
});

const existingLevel = existingPage.extend({ before: permissionLevel, after: permissionLevel });

const finalDetails = z.strictObject({
  stage: z.literal('final'),
  steward: roleFact,
  diagnostics: z.array(
    z.strictObject({
      id: text.min(1),
      subject: z.enum(['permission', 'history-access']),
      scope: z.enum(['entity', 'selection']),
      sourceRef: subject.nullable(),
    }),
  ),
  decisions: z.array(
    z.strictObject({
      page,
      kind,
      choice: decisionChoice,
      from: z.enum(['default', 'exception']).optional(),
      subjects: z.array(subject),
      diagnosticIds,
      scopeDigest: digest,
    }),
  ),
  facts,
  syntheticRoles: z.array(z.strictObject({ ref: PlanRefSchema, name: text, people: z.array(PlanRefSchema) })),
  pages: z.array(
    z.strictObject({
      page: PlanRefSchema,
      pageId: TargetIdSchema,
      policyId: TargetIdSchema,
      own: z.boolean(),
      anchorPageId: TargetIdSchema,
      proofDigest: digest,
    }),
  ),
  policies: z.array(z.strictObject({ policyId: TargetIdSchema, bindings: z.array(binding), bindingDigest: digest })),
  proofSubjects: z.strictObject({ roleIds: targetIds, userIds: targetIds }),
  proofs: z.array(z.strictObject({ digest, policyBindingDigest: digest, levels: text })),
  notes: z.array(
    z.strictObject({
      subject,
      action: AccessContributionSchema.shape.accessChanges.element.shape.action,
      reasons: z.array(z.enum(REASON_ORDER)),
      activationIncreases: z.array(z.strictObject({ userId: TargetIdSchema, before: permissionLevel, after: permissionLevel })).optional(),
    }),
  ),
  existingIncreases: z.array(
    z.strictObject({
      userId: TargetIdSchema,
      name: text,
      status: z.number().int(),
      policyId: TargetIdSchema,
      headRevision: TargetIdSchema,
      path: text,
      before: permissionLevel,
      after: permissionLevel,
      pages: z.array(existingLevel),
      claimExceptions: z.array(existingLevel),
    }),
  ),
});

const details = z.union([z.strictObject({ stage: z.literal('discovery') }), finalDetails]);

export const parseAccessDetails = (value: unknown): AccessDetails => details.parse(value) as unknown as AccessDetails;

const fail = (rule: string): never => {
  throw new Error(`import access: ${rule}`);
};
const require_ = (ok: boolean, rule: string): void => {
  if (!ok) fail(rule);
};
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;
const rowKey = (row: Readonly<{ subject: string; action: string }>): string => `${row.subject}\0${row.action}`;

type Final = Extract<AccessDetails, { stage: 'final' }>;

/** V2 and V3: the pages, their placement and the policies with their bindings. */
function checkPlacement(contribution: AccessContribution, value: Final): void {
  const expected = [
    ...contribution.historySelections.map((selection) => selection.page as string),
    ...(contribution.selectedRevisionRefs.includes('helper/revision/root') ? ['helper/root'] : []),
  ];
  const pages = value.pages.map((entry) => entry.page as string);
  require_(unique(pages) && sameStrings(pages, expected), 'V2 pages');

  const rows = contribution.explicitPolicies;
  const own = value.pages.filter((entry) => entry.own);
  require_(unique(rows.map((row) => row.pageRef)) && unique(rows.map((row) => row.policyId)), 'V3 explicit policies repeated');
  require_(
    sameStrings(
      rows.map((row) => `${row.pageRef}\0${row.policyId}`),
      own.map((entry) => `${entry.page}\0${entry.policyId}`),
    ) && rows.length === own.length,
    'V3 explicit policies and own pages',
  );
  const policies = new Map(value.policies.map((policy) => [policy.policyId, policy]));
  require_(policies.size === value.policies.length && policies.size === rows.length, 'V3 policies');
  for (const row of rows) {
    const policy = policies.get(row.policyId);
    if (!policy) return fail('V3 policy of an explicit policy');
    const canonical = canonicalizeBindings(policy.bindings);
    require_(row.bindingCount === policy.bindings.length && canonical.digest === policy.bindingDigest, 'V3 bindings');
    require_(accessDigest(canonical.sorted) === accessDigest(policy.bindings), 'V3 binding order');
  }
  require_(
    value.pages.every((entry) => policies.has(entry.policyId)),
    'V3 inherited policy',
  );
}

/** V4: rows and notes are one to one, and the choices that change what is readable have their rows. */
function checkRows(contribution: AccessContribution, value: Final): void {
  const rows = contribution.accessChanges.map(rowKey);
  const notes = value.notes.map(rowKey);
  require_(unique(rows) && unique(notes) && sameStrings(rows, notes) && rows.length === notes.length, 'V4 rows and notes');
  const present = new Set(rows);
  for (const { page: ref, approval } of contribution.historySelections) {
    if (approval === 'narrow-page') require_(present.has(`${ref}\0narrow-page-access`), 'V4 narrow-page row');
    if (approval === 'expose-history') require_(present.has(`${ref}\0expose-history`), 'V4 expose-history row');
  }
  const subjects = new Set<string>(contribution.accessChanges.map((change) => change.subject));
  for (const decision of value.decisions) {
    const { choice } = decision;
    if (typeof choice !== 'object' && choice !== 'like-page' && choice !== 'narrow-page') continue;
    require_(
      decision.subjects.every((ref) => subjects.has(ref)),
      'V4 decision without its rows',
    );
  }
}

/** V5: levels, proofs and synthetic Roles. */
function checkProofs(contribution: AccessContribution, value: Final): void {
  const { roleIds, userIds } = value.proofSubjects;
  require_(unique(roleIds) && unique(userIds), 'V5 proof subjects');
  const length = 1 + roleIds.length + userIds.length;
  const proofs = new Map(value.proofs.map((proof) => [proof.digest, proof]));
  require_(proofs.size === value.proofs.length, 'V5 proofs repeated');
  for (const proof of value.proofs) {
    require_(proof.levels.length === length && /^[nrcem]*$/.test(proof.levels), 'V5 levels');
    require_(proof.digest === accessDigest([proof.policyBindingDigest, proof.levels]), 'V5 proof digest');
  }
  const policies = new Map(value.policies.map((policy) => [policy.policyId, policy]));
  const used = new Set<string>();
  const usedPolicies = new Set<string>();
  for (const entry of value.pages) {
    const proof = proofs.get(entry.proofDigest);
    if (!proof) return fail('V5 page proof');
    require_(proof.policyBindingDigest === policies.get(entry.policyId)?.bindingDigest, 'V5 proof of the policy');
    used.add(entry.proofDigest);
    usedPolicies.add(entry.policyId);
  }
  require_(used.size === proofs.size, 'V5 unused proof');
  require_(usedPolicies.size === policies.size, 'V5 unused policy');

  const roles = value.syntheticRoles;
  require_(
    unique(roles.map((role) => role.ref)) &&
      accessDigest(roles.map(({ ref, name }) => ({ ref, name }))) === accessDigest(contribution.syntheticRoles.map(({ ref, name }) => ({ ref, name }))),
    'V5 synthetic Roles',
  );
  const memberships = roles.flatMap((role) => role.people.map((person) => `${person}\0${role.ref}`));
  require_(
    unique(memberships) &&
      memberships.length === contribution.syntheticMemberships.length &&
      sameStrings(
        memberships,
        contribution.syntheticMemberships.map(({ person, role }) => `${person}\0${role}`),
      ),
    'V5 synthetic memberships',
  );
}

/** V4 reasons, and V6: activation increases stand on page rows only, together with their reason. */
function checkNotes(value: Final): void {
  for (const note of value.notes) {
    require_(note.reasons.length > 0, 'V4 row without a reason');
    require_(!(note.subject.startsWith('page/') && note.reasons.includes('follows-page')), 'V4 a page does not follow itself');
    const order = note.reasons.map((reason) => REASON_ORDER.indexOf(reason));
    require_(
      order.every((position, i) => i === 0 || order[i - 1] < position),
      'V6 reason order',
    );
    const pageRow = note.subject.startsWith('page/') && note.action !== 'expose-history';
    const increases = note.activationIncreases;
    if (increases) {
      require_(pageRow && increases.length > 0 && note.reasons.includes('allowed-when-activated'), 'V6 activation increases');
      require_(
        increases.every((entry, i) => (i === 0 || compareUtf8(increases[i - 1].userId, entry.userId) < 0) && compareLevel(entry.before, entry.after) < 0),
        'V6 activation order',
      );
    } else require_(!(pageRow && note.reasons.includes('allowed-when-activated')), 'V6 activation without increases');
  }
}

/** V7: a resolved diagnostic is settled by the decisions of its subject, and history choices name their own. */
function checkResolved(contribution: AccessContribution, value: Final): void {
  const diagnostics = new Map(value.diagnostics.map((diagnostic) => [diagnostic.id, diagnostic]));
  require_(diagnostics.size === value.diagnostics.length, 'V7 diagnostics repeated');
  require_(unique(contribution.resolvedDecisionIds), 'V7 resolved repeated');
  const pages = contribution.historySelections.map((selection) => selection.page as string);
  const byKind = new Map(value.decisions.map((decision) => [`${decision.kind}\0${decision.page}`, decision]));
  require_(byKind.size === value.decisions.length, 'V7 decisions repeated');
  const settles = (kind: AccessKind, ref: string, id: string): boolean => !!byKind.get(`${kind}\0${ref}`)?.diagnosticIds.includes(id);
  const files = new Map<string, AccessDecision>();
  for (const decision of value.decisions) if (decision.kind === 'differentFiles') for (const ref of decision.subjects) files.set(ref, decision);

  for (const id of contribution.resolvedDecisionIds) {
    const diagnostic = diagnostics.get(id);
    if (!diagnostic) return fail('V7 unknown resolved diagnostic');
    const source = diagnostic.sourceRef;
    if (diagnostic.subject === 'history-access') require_(source !== null && settles('differentHistory', source, id), 'V7 history diagnostic');
    else if (diagnostic.scope === 'selection')
      require_(
        pages.every((ref) => settles('unknownPages', ref, id)),
        'V7 selection diagnostic',
      );
    else if (source?.startsWith('attachment/')) require_(!!files.get(source)?.diagnosticIds.includes(id), 'V7 attachment diagnostic');
    else require_(source !== null && settles('unknownPages', source, id), 'V7 page diagnostic');
  }
  const history = groupBy(
    value.diagnostics.filter((diagnostic) => diagnostic.subject === 'history-access'),
    (diagnostic) => diagnostic.sourceRef as string,
  );
  for (const selection of contribution.historySelections) {
    const own = history.get(selection.page) ?? [];
    require_(
      unique(selection.diagnosticIds) &&
        sameStrings(
          selection.diagnosticIds,
          own.map((diagnostic) => diagnostic.id),
        ),
      'V7 history selection diagnostics',
    );
  }
}

/** Returns the value it was given; a violation is thrown. */
export function parseAccessContribution(value: unknown): AccessContribution {
  AccessContributionSchema.parse(value);
  const contribution = value as AccessContribution;
  const parsed = parseAccessDetails(contribution.details);
  if (parsed.stage === 'discovery') {
    require_(
      contribution.syntheticRoles.length > 0 &&
        contribution.accessChanges.length === 0 &&
        contribution.accessBefores.length === 0 &&
        contribution.accessAfters.length === 0 &&
        contribution.explicitPolicies.length === 0 &&
        contribution.resolvedDecisionIds.length === 0,
      'V1 discovery',
    );
    return contribution;
  }
  checkPlacement(contribution, parsed);
  checkRows(contribution, parsed);
  checkProofs(contribution, parsed);
  checkNotes(parsed);
  checkResolved(contribution, parsed);
  return contribution;
}

/** The diagnostics and the scope of every decision, against the sealed bundle's required decisions. */
export function verifyAccessContribution(
  value: AccessContribution,
  facts: Readonly<{ bundleDigest: Digest; requiredDecisions: readonly ValidationDiagnosticSummary[] }>,
): void {
  const parsed = parseAccessDetails(value.details);
  if (parsed.stage !== 'final') return fail('a discovery result is not a plan');
  require_(accessDigest(parsed.diagnostics) === accessDigest(accessDiagnostics(facts.requiredDecisions)), 'diagnostics of the bundle');
  for (const decision of parsed.decisions) {
    require_(decision.scopeDigest === decisionScopeDigest(facts.bundleDigest, decision), 'decision scope');
  }
}
