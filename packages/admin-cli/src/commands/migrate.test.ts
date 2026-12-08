import { type MigrationCliApi, printMigrationList, printMigrationPlan } from './migrate';

type PlanEntry = Awaited<ReturnType<MigrationCliApi['plan']>>[number];

const ordinaryPending: PlanEntry = {
  id: 'user-unique-prepare',
  fromVersion: '1.x',
  toVersion: '2.0',
  layer: 'preflight',
  severity: 'blocking',
  description: 'Deduplicate usernames',
  pending: true,
  detail: { summary: '2 duplicate groups' },
};
const ordinaryClean: PlanEntry = { ...ordinaryPending, id: 'wikilink-format', severity: 'cosmetic', pending: false, detail: null };
const explicitDisabled: PlanEntry = {
  id: 'authorization-enable-page-marker-producers',
  fromVersion: '2.1',
  toVersion: '2.1',
  layer: 'preflight',
  severity: 'blocking',
  explicitOnly: true,
  description: 'Enable the page-marker-producers authorization arm',
  pending: true,
  detail: { summary: 'arm page-marker-producers is disabled; prerequisites do not hold (closures not ready: creation-protocol)' },
};
const explicitEnabled: PlanEntry = {
  ...explicitDisabled,
  id: 'authorization-enable-revision-staging',
  description: 'Enable the revision-staging authorization arm',
  pending: false,
  detail: { summary: 'arm revision-staging is enabled; prerequisites hold' },
};

const planOutput = async (entries: PlanEntry[]): Promise<string[]> => {
  const lines: string[] = [];
  const api = { plan: jest.fn(async () => entries), latestTarget: () => '2.1' };
  await printMigrationPlan(api, { allLayers: false, json: false }, (line) => lines.push(line));
  expect(api.plan).toHaveBeenCalledWith({ allLayers: false });
  return lines;
};

// Case: D-2 の plan が `explicitOnly` を通常の pending と「個別に適用」の案内から外し、別欄に未適用・有効済みの両方を状態と判定結果つきで出す、list が印を出す
describe('migrate plan', () => {
  it('keeps explicit-only migrations out of the pending list and the apply-each advice', async () => {
    const lines = await planOutput([ordinaryPending, ordinaryClean, explicitEnabled, explicitDisabled]);
    const section = lines.indexOf('Maintenance-only migrations (apply only by id, with every API replica stopped):');
    expect(section).toBeGreaterThan(0);
    const before = lines.slice(0, section).join('\n');
    expect(before).toContain('[1/1] user-unique-prepare');
    expect(before).toContain('Apply each pending migration listed above individually');
    expect(before).not.toContain('authorization-enable');
  });

  it('lists applied and unapplied explicit-only migrations in their own section with state and detect verdict', async () => {
    const lines = await planOutput([ordinaryPending, explicitEnabled, explicitDisabled]);
    const section = lines.slice(lines.indexOf('Maintenance-only migrations (apply only by id, with every API replica stopped):') + 1).join('\n');
    expect(section).toContain('authorization-enable-revision-staging applied (2.1 → 2.1)');
    expect(section).toContain('Detected: arm revision-staging is enabled; prerequisites hold');
    expect(section).toContain('authorization-enable-page-marker-producers not applied (2.1 → 2.1)');
    expect(section).toContain('Detected: arm page-marker-producers is disabled; prerequisites do not hold (closures not ready: creation-protocol)');
  });

  it('still shows the section when nothing ordinary is pending, and omits it when there is no explicit-only migration', async () => {
    const onlyExplicit = await planOutput([ordinaryClean, explicitDisabled]);
    expect(onlyExplicit).toContain('No pending migrations.');
    expect(onlyExplicit).not.toContain('Apply each pending migration listed above individually: `crowi-admin migrate apply --id <id>`.');
    expect(onlyExplicit.join('\n')).toContain('authorization-enable-page-marker-producers not applied');

    const none = await planOutput([ordinaryPending]);
    expect(none.join('\n')).not.toContain('Maintenance-only');
  });

  it('emits the facade entries unchanged as JSON', async () => {
    const lines: string[] = [];
    await printMigrationPlan({ plan: async () => [explicitDisabled], latestTarget: () => '2.1' }, { allLayers: true, json: true }, (line) => lines.push(line));
    expect(JSON.parse(lines.join('\n'))).toEqual({ latestTarget: '2.1', entries: [explicitDisabled] });
  });
});

// Case: D-2 の plan が `explicitOnly` を通常の pending と「個別に適用」の案内から外し、別欄に未適用・有効済みの両方を状態と判定結果つきで出す、list が印を出す
describe('migrate list', () => {
  it('marks explicit-only migrations and leaves the others as they were', () => {
    const lines: string[] = [];
    const strip = ({ pending: _p, detail: _d, ...summary }: PlanEntry) => summary;
    printMigrationList({ list: () => [strip(ordinaryPending), strip(explicitEnabled)] }, { json: false }, (line) => lines.push(line));
    const ordinary = lines.find((line) => line.startsWith('user-unique-prepare'));
    const explicit = lines.find((line) => line.startsWith('authorization-enable-revision-staging'));
    expect(ordinary).toMatch(/\[blocking\]\s+Deduplicate usernames$/);
    expect(ordinary).not.toContain('explicit');
    expect(explicit).toMatch(/\[blocking\]\s+\[explicit --id only\] Enable the revision-staging authorization arm$/);
  });
});
