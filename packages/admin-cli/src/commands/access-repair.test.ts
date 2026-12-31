import { createProgram } from '../cli';
import { type AccessRepairApi, type AccessRepairDeps, formatAccessRepairResult, runAccessRepair } from './access-repair';

/**
 * `crowi-admin access-repair`: every apply and every domain resume needs both stop confirmations on the invocation
 * itself; a resume without them reaches only the obligation retry; the runtime is always torn down; and nothing but
 * identifiers and closed codes is printed.
 */

const ACTOR = '0123456789abcdef01234567';
const REPAIR = '89abcdef0123456789abcdef';
const SECRET = 'request-file-secret-sentinel';
const KINDS = ['add-manager', 'repoint-page', 'resume-operation', 'repair-marker', 'adopt-marker', 'close-unproven-operation', 'reconcile-relations'] as const;

function fakeApi(overrides: Partial<AccessRepairApi> = {}) {
  const calls: string[] = [];
  const teardown = jest.fn(async () => undefined);
  const api: AccessRepairApi = {
    Crowi: class {
      async initForCli() {
        calls.push('init');
      }
      teardownForCli = teardown;
    } as unknown as AccessRepairApi['Crowi'],
    previewMaintenanceRecoveryRepair: jest.fn(async () => ({
      executable: true,
      consequence: 'release-marker',
      confirmationDigest: 'd',
      expected: {},
      command: {},
    })),
    runMaintenanceRecoveryRepair: jest.fn(async () => {
      calls.push('apply');
      return { kind: 'result', result: { operationId: REPAIR, outcome: 'repaired', resolution: 'applied', secret: SECRET } };
    }),
    resumeMaintenanceRecoveryRepair: jest.fn(async () => {
      calls.push('domain-resume');
      return { kind: 'result', result: { operationId: REPAIR, outcome: 'repaired', resolution: 'applied' } };
    }),
    resumeRecoveryRepair: jest.fn(async () => {
      calls.push('obligations');
      return { operationId: REPAIR, outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' };
    }),
    openRecoveryMaintenance: jest.fn(() => ({ capability: true })),
    createDefaultAuthorizationPorts: jest.fn(() => ({})),
    isActiveAdminPrimary: jest.fn(async () => true),
    toObjectId: (hex) => hex,
    redactErrorReason: () => 'redacted',
    ...overrides,
  };
  return { api, calls, teardown };
}

const depsOf = (api: AccessRepairApi | null, file: unknown = {}): AccessRepairDeps => ({
  loadApi: () => api,
  readFile: () => (typeof file === 'string' ? file : JSON.stringify(file)),
  cwd: () => '/runner',
  env: {},
});

const both = { maintenance: true, confirmQuiesced: true };

describe('access repair command', () => {
  describe('全7kindのapply/未完domain resumeに両flags必須、flags無しは義務のみ、actor/key、JSON非露出、teardown、0/1/2 exit', () => {
    it('refuses every apply without both stop confirmations, before anything is loaded', async () => {
      for (const kind of KINDS) {
        const { api, calls } = fakeApi();
        const request = { command: { kind }, expected: {}, confirmationDigest: 'd', confirm: true, secret: SECRET };
        for (const flags of [{}, { maintenance: true }, { confirmQuiesced: true }]) {
          const result = await runAccessRepair('apply', { actorUserId: ACTOR, idempotencyKey: 'k', requestFile: 'r.json', ...flags }, depsOf(api, request));
          expect({ kind, flags, exitCode: result.exitCode }).toEqual({ kind, flags, exitCode: 2 });
          expect(result.lines.join('\n')).not.toContain(SECRET);
        }
        expect(calls).toEqual([]);
        const applied = await runAccessRepair('apply', { actorUserId: ACTOR, idempotencyKey: 'k', requestFile: 'r.json', ...both }, depsOf(api, request));
        expect({ kind, exitCode: applied.exitCode }).toEqual({ kind, exitCode: 0 });
        expect(calls).toEqual(['init', 'apply']);
        // The DTO is printed through its allow-list: whatever else a result carried stays out.
        expect(applied.lines.join('\n')).not.toContain(SECRET);
      }
    });

    it('runs a domain resume only with both confirmations, and reaches only the obligations without them', async () => {
      const { api, calls, teardown } = fakeApi();
      expect((await runAccessRepair('resume', { actorUserId: ACTOR, operationId: REPAIR, maintenance: true }, depsOf(api))).exitCode).toBe(2);
      const obligations = await runAccessRepair('resume', { actorUserId: ACTOR, operationId: REPAIR }, depsOf(api));
      expect(obligations).toEqual({ lines: [JSON.stringify({ operationId: REPAIR, outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' })], exitCode: 1 });
      expect(calls).toEqual(['init', 'obligations']);
      const domain = await runAccessRepair('resume', { actorUserId: ACTOR, operationId: REPAIR, ...both }, depsOf(api));
      expect(domain.exitCode).toBe(0);
      expect(calls).toEqual(['init', 'obligations', 'init', 'domain-resume']);
      expect(teardown).toHaveBeenCalledTimes(2);
    });

    it('refuses a preview and an obligation-only resume by an actor who is not an active administrator', async () => {
      const { api, calls, teardown } = fakeApi({ isActiveAdminPrimary: jest.fn(async () => false) });
      const notAdmin = { lines: ['crowi-admin: access-repair: the actor is not an active administrator'], exitCode: 1 };
      expect(await runAccessRepair('preview', { actorUserId: ACTOR, requestFile: 'r.json' }, depsOf(api, { command: { kind: 'add-manager' } }))).toEqual(
        notAdmin,
      );
      expect(await runAccessRepair('resume', { actorUserId: ACTOR, operationId: REPAIR }, depsOf(api))).toEqual(notAdmin);
      expect(api.previewMaintenanceRecoveryRepair).not.toHaveBeenCalled();
      expect(calls).toEqual(['init', 'init']);
      expect(teardown).toHaveBeenCalledTimes(2);
    });

    it('prints the targets and the evidence a preview returns', async () => {
      const targets = [
        { policyId: REPAIR, source: 'own', access: 'not-wider', bindings: [], readers: { total: 1, onlyHere: 0, byLink: false } },
        { policyId: ACTOR, source: 'inherited', access: 'may-widen', bindings: [], readers: null },
      ];
      const evidence = { lastChange: 'follow', pagesFollowingOwn: 2, unusableOwnPolicyId: null };
      const { api } = fakeApi({
        previewMaintenanceRecoveryRepair: jest.fn(async () => ({ executable: true, code: 'REPAIR_ACCESS_MAY_WIDEN', targets, evidence, secret: SECRET })),
      });
      const result = await runAccessRepair('preview', { actorUserId: ACTOR, requestFile: 'r' }, depsOf(api, { command: {} }));
      expect(result).toEqual({ lines: [JSON.stringify({ executable: true, code: 'REPAIR_ACCESS_MAY_WIDEN', targets, evidence })], exitCode: 0 });
    });

    it('requires a valid actor, key, operation id and request file, and maps each outcome to its exit code', async () => {
      const { api } = fakeApi();
      expect((await runAccessRepair('apply', { actorUserId: 'nope', idempotencyKey: 'k', requestFile: 'r', ...both }, depsOf(api))).exitCode).toBe(2);
      expect((await runAccessRepair('apply', { actorUserId: ACTOR, requestFile: 'r', ...both }, depsOf(api))).exitCode).toBe(2);
      expect((await runAccessRepair('resume', { actorUserId: ACTOR, operationId: 'x' }, depsOf(api))).exitCode).toBe(2);
      const broken = await runAccessRepair(
        'apply',
        { actorUserId: ACTOR, idempotencyKey: 'k', requestFile: 'r', ...both },
        depsOf(api, `{ not json ${SECRET}`),
      );
      expect(broken.exitCode).toBe(2);
      expect(broken.lines.join('\n')).not.toContain(SECRET);

      expect(formatAccessRepairResult({ kind: 'result', result: { operationId: REPAIR, outcome: 'repaired', resolution: 'closed-unproven' } }).exitCode).toBe(
        0,
      );
      expect(
        formatAccessRepairResult({ kind: 'result', result: { operationId: REPAIR, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } }).exitCode,
      ).toBe(1);
      expect(
        formatAccessRepairResult({ kind: 'result', result: { operationId: REPAIR, outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: true } }).exitCode,
      ).toBe(1);
      const failing = { operationId: REPAIR, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING', expectedOutcome: 'failed' };
      expect(JSON.parse(formatAccessRepairResult({ kind: 'result', result: failing }).lines[0] ?? '')).toEqual(failing);
      expect(formatAccessRepairResult({ kind: 'refused', code: 'RESTORE_METADATA_REQUIRED' })).toEqual({
        lines: [JSON.stringify({ outcome: 'refused', code: 'RESTORE_METADATA_REQUIRED' })],
        exitCode: 1,
      });
      expect(formatAccessRepairResult({ kind: 'idempotency-conflict' }).exitCode).toBe(2);
      expect(formatAccessRepairResult({ kind: 'invalid', fields: ['request'] }).exitCode).toBe(2);
    });

    it('never prints a driver message or a stack, and tears the runtime down when the step or the boot fails', async () => {
      const failingStep = fakeApi({
        runMaintenanceRecoveryRepair: jest.fn(async () => {
          throw new Error(`MongoServerError: password=${SECRET}`);
        }),
      });
      const failed = await runAccessRepair('apply', { actorUserId: ACTOR, idempotencyKey: 'k', requestFile: 'r', ...both }, depsOf(failingStep.api, {}));
      expect(failed).toEqual({ lines: ['crowi-admin: access-repair failed: redacted'], exitCode: 1 });
      expect(failingStep.teardown).toHaveBeenCalledTimes(1);

      const teardown = jest.fn(async () => undefined);
      const failingBoot = fakeApi({
        Crowi: class {
          async initForCli() {
            throw new Error(`boot ${SECRET}`);
          }
          teardownForCli = teardown;
        } as unknown as AccessRepairApi['Crowi'],
      });
      const boot = await runAccessRepair('preview', { actorUserId: ACTOR, requestFile: 'r' }, depsOf(failingBoot.api, { command: {} }));
      expect(boot.exitCode).toBe(1);
      expect(boot.lines.join('\n')).not.toContain(SECRET);
      expect(teardown).toHaveBeenCalledTimes(1);
      expect((await runAccessRepair('preview', { actorUserId: ACTOR, requestFile: 'r' }, depsOf(null, {}))).exitCode).toBe(1);
    });

    it('boots as an access repair, so that it starts on a wiki whose damage keeps every other process from starting', async () => {
      const init = jest.fn(async () => undefined);
      const { api } = fakeApi({
        Crowi: class {
          initForCli = init;
          teardownForCli = async () => undefined;
        } as unknown as AccessRepairApi['Crowi'],
      });
      await runAccessRepair('preview', { actorUserId: ACTOR, requestFile: 'r' }, depsOf(api, { command: {} }));
      expect(init).toHaveBeenCalledWith({ accessRepair: true });
    });

    it('registers preview, apply and resume under the root program', () => {
      const program = createProgram();
      const command = program.commands.find((candidate) => candidate.name() === 'access-repair');
      expect(command?.commands.map((sub) => sub.name()).sort()).toEqual(['apply', 'preview', 'resume']);
    });
  });
});
