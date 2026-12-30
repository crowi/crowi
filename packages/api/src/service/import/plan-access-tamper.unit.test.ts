/**
 * Every value, decision and digest of the access contribution changed one place at a time: the write or the re-check
 * has to refuse it, and the plans as made have to pass both.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ADMINS,
  finalDetails,
  membershipRecord,
  pageRecords,
  personRecord,
  planAccess,
  readyPlan,
  recheck,
  roleRecord,
  sealAccessBundle,
  world,
} from 'src/test/import-access-fixtures';
import { hex } from 'src/test/import-plan-fixtures';
import { assertCompletePlan, writeImportPlan } from './plan-file';
import type { ImportPlan } from './plan-types';

const HANAKO = hex(0x101);
const HR = hex(0xb0);

let root: string;
let count = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-tamper-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const target = () =>
  world({
    users: [{ id: HANAKO, name: 'hanako', person: 'alice' }],
    roles: [{ id: HR, name: 'HR' }],
  });

/** Every feature of the contribution: a synthetic Role, attachments, past revisions, public access, activation. */
async function richBundle() {
  const dir = path.join(root, `bundle-${++count}`);
  const bundleDigest = await sealAccessBundle(dir, {
    records: [
      personRecord('alice'),
      personRecord('taro'),
      roleRecord('sales'),
      membershipRecord('sales', 'taro'),
      ...pageRecords([
        {
          id: 'notes',
          historyAccess: 'unknown',
          policy: { access: { everyone: 'none', principals: { 'person/alice': 'read', 'person/taro': 'read' } } },
          past: [{ access: { everyone: 'none', principals: { 'person/alice': 'read' } } }],
          attachments: [{ id: 'f1', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read' } } } }],
        },
        { id: 'public', policy: { access: { everyone: 'read', anonymous: 'read', principals: {} } } },
        { id: 'suspended', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } },
      ]),
    ],
  });
  return { dir, bundleDigest };
}

const ACCESS = {
  steward: ADMINS,
  publicPages: { everyone: 'read' },
  unknownPages: { everyone: 'read' },
  differentFiles: 'like-page',
  differentHistory: 'like-page',
  cannotExpress: 'allow-when-activated',
};

type Path = (string | number)[];

/** Every place of a value, with what it holds. */
function* places(value: unknown, at: Path = []): Generator<{ at: Path; value: unknown }> {
  yield { at, value };
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) yield* places(item, [...at, i]);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) yield* places(item, [...at, key]);
  }
}

const LEVELS = ['none', 'read', 'comment', 'edit', 'manage'];

/** Another value of the same kind, so that shape checks alone cannot refuse it. */
function changedLeaf(value: unknown): unknown[] {
  if (typeof value === 'boolean') return [!value];
  if (typeof value === 'number') return [value + 1];
  if (value === null) return [hex(0x999)];
  if (typeof value !== 'string') return [];
  if (LEVELS.includes(value)) return [LEVELS[(LEVELS.indexOf(value) + 1) % LEVELS.length]];
  if (/^[0-9a-f]{64}$/.test(value)) return [`${value.slice(0, 63)}${value.endsWith('0') ? '1' : '0'}`];
  if (/^[0-9a-f]{24}$/.test(value)) return [`${value.slice(0, 23)}${value.endsWith('0') ? '1' : '0'}`];
  return [`${value}x`];
}

function replaced(plan: ImportPlan, at: Path, edit: (parent: any, key: string | number) => void): ImportPlan {
  const copy = structuredClone(plan) as any;
  const base = copy.permissions.value;
  const parent = at.slice(0, -1).reduce((current: any, key) => current[key], base);
  edit(parent, at[at.length - 1]);
  return copy;
}

/**
 * The changes that leave the plan meaning the same access, which only the plan's digest detects: how a choice was
 * reached, and the identifiers allocated for a policy, which the re-check takes from the accepted plan.
 */
const HARMLESS = /^(details\.decisions\.\d+\.from|explicitPolicies\.\d+\.(headRevision|manifestId|operationId|idempotencyKey))$/;

describe('page access tamper sweep (AC-10, AC-11, AC-21)', () => {
  let plan: ImportPlan;
  let run: Awaited<ReturnType<typeof planAccess>>;
  let worldOf: ReturnType<typeof target>;
  let bundleDir: string;
  beforeAll(async () => {
    const bundle = await richBundle();
    bundleDir = bundle.dir;
    worldOf = target();
    run = await planAccess({ ...bundle, mappingDir: root, world: worldOf, access: ACCESS });
    plan = readyPlan(run);
  }, 60_000);

  const accepted = async (changed: ImportPlan): Promise<boolean> => {
    try {
      assertCompletePlan(changed, run.providers);
    } catch {
      return false;
    }
    const file = path.join(root, `plan-${++count}.json`);
    try {
      await writeImportPlan(changed, file, bundleDir, run.providers);
    } catch {
      return false;
    }
    try {
      return (await recheck(run, changed, worldOf)).kind === 'matches';
    } catch {
      return false;
    }
  };

  it('accepts the plan as made and uses every part of the contribution', async () => {
    const details = finalDetails(plan);
    expect(details.syntheticRoles.length).toBeGreaterThan(0);
    expect(details.notes.some((note) => note.activationIncreases)).toBe(true);
    expect(new Set(details.decisions.map((decision) => decision.kind))).toEqual(
      new Set(['publicPages', 'differentFiles', 'differentHistory', 'cannotExpress']),
    );
    expect(plan.permissions.value.accessChanges.length).toBeGreaterThan(3);
    expect(await accepted(plan)).toBe(true);
  }, 60_000);

  it('refuses every changed value', async () => {
    const survivors: string[] = [];
    const all = [...places(plan.permissions.value)].filter(({ at, value }) => at.length > 0 && (typeof value !== 'object' || value === null));
    for (const { at, value } of all) {
      for (const next of changedLeaf(value)) {
        const name = at.join('.');
        if (HARMLESS.test(name)) continue;
        if (await accepted(replaced(plan, at, (parent, key) => (parent[key] = next)))) survivors.push(`${name}: ${String(value)} -> ${String(next)}`);
      }
    }
    expect(survivors).toEqual([]);
  }, 600_000);

  it('refuses every dropped or repeated list entry', async () => {
    const survivors: string[] = [];
    for (const { at, value } of places(plan.permissions.value)) {
      if (!Array.isArray(value)) continue;
      for (let i = 0; i < value.length; i++) {
        const drop = replaced(plan, [...at, i], (parent, key) => parent.splice(key as number, 1));
        const repeat = replaced(plan, [...at, i], (parent, key) => parent.splice(key as number, 0, structuredClone(parent[key as number])));
        if (await accepted(drop)) survivors.push(`${at.join('.')}[${i}] dropped`);
        if (await accepted(repeat)) survivors.push(`${at.join('.')}[${i}] repeated`);
      }
    }
    expect(survivors).toEqual([]);
  }, 600_000);
});
