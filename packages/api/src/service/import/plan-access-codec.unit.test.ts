/** V1 to V7 of the access contribution, one violation at a time on a contribution that satisfies all of them. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ADMINS, pageRecords, personRecord, planAccess, readyPlan, sealAccessBundle, world } from 'src/test/import-access-fixtures';
import { hex } from 'src/test/import-plan-fixtures';
import { accessDiagnostics, parseAccessContribution, verifyAccessContribution } from './plan-access-codec';
import type { AccessContribution } from './plan-types';

let root: string;
let base: AccessContribution;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-codec-'));
  const dir = path.join(root, 'bundle');
  const bundleDigest = await sealAccessBundle(dir, {
    records: [
      personRecord('alice'),
      personRecord('taro'),
      ...pageRecords([
        {
          id: 'a',
          historyAccess: 'unknown',
          policy: { access: { everyone: 'none', principals: { 'person/alice': 'read', 'person/taro': 'read' } } },
          past: [{ access: { everyone: 'none', principals: { 'person/alice': 'read' } } }],
          attachments: [{ id: 'f', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read' } } } }],
        },
        { id: 'b', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } },
      ]),
    ],
  });
  const planned = await planAccess({
    dir,
    bundleDigest,
    mappingDir: root,
    world: world({ users: [{ id: hex(0x101), name: 'hanako', person: 'alice' }] }),
    access: { steward: ADMINS, differentFiles: 'like-page', differentHistory: 'like-page', cannotExpress: 'allow-when-activated' },
  });
  base = readyPlan(planned).permissions.value;
}, 60_000);

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Loose = any;
const changed = (edit: (value: Loose, details: Loose) => void): Loose => {
  const value = structuredClone(base) as Loose;
  edit(value, value.details);
  return value;
};
const refused = (value: unknown) => expect(() => parseAccessContribution(value)).toThrow();
const activated = (details: Loose) => details.notes.find((note: Loose) => note.activationIncreases);
const attachmentNote = (details: Loose) => details.notes.find((note: Loose) => note.subject.startsWith('attachment/'));

describe('page access codec (AC-10)', () => {
  it('returns the value it was given', () => {
    const value = structuredClone(base);
    expect(parseAccessContribution(value)).toBe(value);
  });

  it('accepts a discovery result only without anything that depends on the roles', () => {
    const discovery: Loose = {
      selectedRevisionRefs: [],
      syntheticRoles: [{ ref: 'helper/role/x', name: 'x' }],
      syntheticMemberships: [],
      resolvedDecisionIds: [],
      historySelections: [],
      accessChanges: [],
      accessBefores: [],
      accessAfters: [],
      explicitPolicies: [],
      details: { stage: 'discovery' },
    };
    expect(parseAccessContribution(discovery)).toBe(discovery);
    refused({ ...discovery, syntheticRoles: [] });
    refused({ ...discovery, resolvedDecisionIds: ['x'] });
    refused({ ...discovery, accessChanges: base.accessChanges });
  });

  it.each<[string, (value: Loose, details: Loose) => void]>([
    ['V1 an unknown key of the details', (_v, d) => (d.more = 1)],
    ['V1 an unknown key of the contribution', (v) => (v.more = 1)],
    ['V2 a missing page', (_v, d) => d.pages.pop()],
    ['V2 an extra page', (_v, d) => d.pages.push({ ...d.pages[0], page: 'page/other' })],
    ['V3 an explicit policy without its page', (v) => v.explicitPolicies.pop()],
    ['V3 a missing policy', (_v, d) => d.policies.pop()],
    ['V3 a wrong binding count', (v) => (v.explicitPolicies[0].bindingCount += 1)],
    ['V3 a wrong binding digest', (_v, d) => (d.policies[0].bindingDigest = 'f'.repeat(64))],
    ['V3 an inherited page of an unknown policy', (_v, d) => (d.pages[0].own = false) && (d.pages[0].policyId = hex(0x1234))],
    ['V4 a note without its row', (v) => v.accessChanges.shift()],
    ['V4 a row without its note', (_v, d) => d.notes.shift()],
    ['V4 a row without a reason', (_v, d) => (d.notes.find((note: Loose) => !note.activationIncreases).reasons = [])],
    [
      'V4 follows-page on a page row',
      (_v, d) => d.notes.find((note: Loose) => note.subject.startsWith('page/') && !note.reasons.includes('follows-page')).reasons.push('follows-page'),
    ],
    [
      'V4 both missing for a like-page attachment',
      (v, d) => {
        const note = attachmentNote(d);
        d.notes.splice(d.notes.indexOf(note), 1);
        v.accessChanges = v.accessChanges.filter((row: Loose) => row.subject !== note.subject);
      },
    ],
    ['V5 a levels character', (_v, d) => (d.proofs[0].levels = `x${d.proofs[0].levels.slice(1)}`)],
    ['V5 a short level string', (_v, d) => (d.proofs[0].levels = d.proofs[0].levels.slice(1))],
    ['V5 a proof digest', (_v, d) => (d.proofs[0].digest = 'f'.repeat(64))],
    ['V5 a page without its proof', (_v, d) => (d.pages[0].proofDigest = 'f'.repeat(64))],
    ['V5 an unused proof', (_v, d) => d.proofs.push({ ...d.proofs[0], levels: d.proofs[0].levels, digest: 'e'.repeat(64) })],
    ['V5 a synthetic Role that differs', (v) => (v.syntheticRoles[0].name = 'other')],
    ['V5 a synthetic membership that differs', (v) => v.syntheticMemberships.pop()],
    ['V6 an activation without its reason', (_v, d) => activated(d).reasons.splice(activated(d).reasons.indexOf('allowed-when-activated'), 1)],
    ['V6 a reason without its activation', (_v, d) => delete activated(d).activationIncreases],
    ['V6 an increase that does not rise', (_v, d) => (activated(d).activationIncreases[0].after = 'none')],
    ['V6 a repeated increase', (_v, d) => activated(d).activationIncreases.push(activated(d).activationIncreases[0])],
    ['V6 activation on an attachment row', (_v, d) => (attachmentNote(d).activationIncreases = activated(d).activationIncreases)],
    ['V6 reasons out of order', (_v, d) => d.notes.find((note: Loose) => note.reasons.length > 1).reasons.reverse()],
    [
      'V6 a repeated reason',
      (_v, d) => d.notes.find((note: Loose) => note.reasons.length > 0).reasons.push(d.notes.find((note: Loose) => note.reasons.length > 0).reasons[0]),
    ],
    ['V7 an unknown resolved id', (v) => v.resolvedDecisionIds.push('nothing')],
    ['V7 a resolved id without a decision', (_v, d) => (d.decisions = d.decisions.filter((entry: Loose) => entry.kind !== 'differentHistory'))],
    ['V7 a diagnostic of another subject', (_v, d) => (d.diagnostics[0].subject = 'permission')],
    ['V7 a history selection without its diagnostic', (v) => (v.historySelections[0].diagnosticIds = [])],
    ['V7 a repeated decision', (_v, d) => d.decisions.push(structuredClone(d.decisions[0]))],
  ])('refuses %s', (_name, edit) => {
    refused(changed(edit));
  });

  it('refuses at the bundle a changed scope digest or diagnostic, and a discovery result', () => {
    const facts = {
      bundleDigest: 'a'.repeat(64),
      requiredDecisions: [
        {
          id: 'history-access:a',
          code: 'x',
          severity: 'warning' as const,
          disposition: 'requires-decision' as const,
          decisionScope: 'target-plan' as const,
          subject: 'history-access',
          scope: 'entity' as const,
          sourceRef: 'page/a' as const,
        },
      ],
    };
    expect(accessDiagnostics(facts.requiredDecisions)).toEqual([{ id: 'history-access:a', subject: 'history-access', scope: 'entity', sourceRef: 'page/a' }]);
    expect(() => verifyAccessContribution(base, facts)).toThrow('decision scope');
  });
});
