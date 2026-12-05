import type { GlobalOptions } from '../cli';
import { type ResendCommand, renderAccessChangeResult } from './access-change-result';
import { resolveBody } from './body-input';
import type { Profile } from './config';
import { authedFetch, CliError, EXIT } from './http';

export const PLAN_FILE_MAX_BYTES = 131072;

export interface PlanOptions {
  file: string;
  dryRun?: boolean;
  idempotencyKey?: string;
  previewDigest?: string;
}

const invalid = (message: string) => new CliError(message, { exitCode: EXIT.INVALID });

/** Read a plan file (`-` is stdin) as one JSON object, refusing more than 128 KiB before anything is sent. */
export async function readPlanFile(file: string): Promise<Record<string, unknown>> {
  const text = await resolveBody(file === '-' ? { stdin: true } : { file });
  if (text === undefined || Buffer.byteLength(text, 'utf8') > PLAN_FILE_MAX_BYTES) {
    throw invalid(`the plan file must be at most ${PLAN_FILE_MAX_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw invalid(`the plan file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid('the plan file must be one JSON object');
  return parsed as Record<string, unknown>;
}

/** Throw (exit 6) when the file has a key outside `allowed`. */
export function rejectExtraKeys(file: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(file).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw invalid(`unexpected key in the plan file: ${extra.join(', ')} (allowed: ${allowed.join(', ')})`);
}

/** The argv a resend repeats: the file, the preview digest when given, and the fixed creation key. */
export function planResendArgs(head: readonly string[], options: PlanOptions, key: string): string[] {
  return [
    ...head,
    '--file',
    options.file,
    ...(options.previewDigest === undefined ? [] : ['--preview-digest', options.previewDigest]),
    '--idempotency-key',
    key,
  ];
}

export interface SubmitInput {
  profile: Profile;
  globals: GlobalOptions;
  command: Record<string, unknown>;
  options: PlanOptions;
  /** Called only for a save, after the creation key is fixed and printed. */
  resendFor: (key: string) => ResendCommand;
  fixKey: () => string;
  report: (err: unknown, resend: ResendCommand | null) => never;
}

/**
 * `--dry-run` posts to the preview route (no key). A save fixes and prints the creation key first, then posts with it;
 * a lost response is recovered by resending the same arguments and key.
 */
export async function submitPlan(input: SubmitInput): Promise<void> {
  const { profile, globals, command, options } = input;
  const body = { command, ...(options.previewDigest === undefined ? {} : { previewDigest: options.previewDigest }) };
  let response: unknown;
  let resend: ResendCommand | null = null;
  try {
    if (options.dryRun) {
      response = await authedFetch(profile, 'POST', '/access-change-plans/preview', { json: body });
    } else {
      const key = input.fixKey();
      resend = input.resendFor(key);
      response = await authedFetch(profile, 'POST', '/access-change-plans', { json: body, headers: { 'Idempotency-Key': key } });
    }
  } catch (err) {
    input.report(err, resend);
  }
  renderAccessChangeResult({ surface: options.dryRun ? 'preview' : 'plan', body: response, globals });
}
