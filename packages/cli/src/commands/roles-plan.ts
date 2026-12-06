import type { Command } from 'commander';

import { creationKeyFor, reportAccessChangeError, resendCommandFor, ROLES_PLAN_SCOPES } from '../lib/access-change-result';
import { type PlanOptions, planResendArgs, readPlanFile, rejectExtraKeys, submitPlan } from '../lib/plan-submit';
import { requireProfile } from './_shared';

interface Variant {
  name: string;
  kind: string;
  fields: readonly string[];
  description: string;
}

const VARIANTS: readonly Variant[] = [
  { name: 'create', kind: 'role.create', fields: ['values'], description: 'Plan creating a Role: {"values":{...}}' },
  { name: 'update', kind: 'role.update', fields: ['roleId', 'values'], description: 'Plan updating a Role: {"roleId":"...","values":{...}}' },
  { name: 'delete', kind: 'role.delete', fields: ['roleId'], description: 'Plan deleting a Role: {"roleId":"..."}' },
  { name: 'member-add', kind: 'membership.add', fields: ['roleId', 'userId'], description: 'Plan adding a user to a Role: {"roleId":"...","userId":"..."}' },
  {
    name: 'member-remove',
    kind: 'membership.remove',
    fields: ['roleId', 'userId'],
    description: 'Plan removing a user from a Role: {"roleId":"...","userId":"..."}',
  },
];

async function runRolesPlan(variant: Variant, options: PlanOptions, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  const file = await readPlanFile(options.file);
  rejectExtraKeys(file, variant.fields);
  // kind always comes from the variant, never from the file.
  const planCommand: Record<string, unknown> = { kind: variant.kind, ...file };
  await submitPlan({
    profile,
    globals,
    command: planCommand,
    options,
    fixKey: () => creationKeyFor({ idempotencyKey: options.idempotencyKey }),
    resendFor: (key) =>
      resendCommandFor({
        profile,
        args: planResendArgs(['roles', 'plan', variant.name], options, key),
        stdin: options.file === '-',
      }),
    report: (err, resend) => reportAccessChangeError(err, { scopeHint: ROLES_PLAN_SCOPES, resend }),
  });
}

/** Attach `plan <variant>` to the `roles` group that `registerRoles` created. */
export function registerRolesPlan(program: Command): void {
  const roles = program.commands.find((c) => c.name() === 'roles');
  if (!roles) throw new Error('registerRolesPlan must run after registerRoles');
  const plan = roles.command('plan').description('Preview (--dry-run) or save a Role / membership change as a plan; a person approves it on the Web');

  for (const variant of VARIANTS) {
    plan
      .command(variant.name)
      .description(variant.description)
      .requiredOption('--file <json>', 'plan file (`-` reads stdin)')
      .option('--dry-run', 'evaluate the change without saving it')
      .option('--idempotency-key <key>', 'creation key (16-128 URL-safe characters); generated and printed when omitted')
      .option('--preview-digest <digest>', 'previewDigest of a preview; the save is refused if the evaluation changed')
      .action(async (options: PlanOptions, command: Command) => runRolesPlan(variant, options, command));
  }
}
