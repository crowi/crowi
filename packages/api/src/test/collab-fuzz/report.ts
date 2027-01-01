import fs from 'node:fs';
import path from 'node:path';
import type { RunResult } from './run';
import { describeStep, type Schedule } from './schedule';

/** Writes what a failing run did, and what every server printed. The `.json` is what `--replay` reads. Returns its path. */
export function writeReport(
  dir: string,
  schedule: Schedule,
  result: RunResult,
  extra: { original?: Schedule; rate?: { failed: number; of: number } } = {},
): string {
  fs.mkdirSync(dir, { recursive: true });
  const name = path.join(dir, `${result.violation?.kind ?? 'ok'}-seed-${schedule.seed}-${schedule.mode}-${Date.now().toString(36)}`);
  fs.writeFileSync(`${name}.json`, `${JSON.stringify({ schedule, violation: result.violation, ...extra }, null, 2)}\n`);
  const lines = [
    `seed ${schedule.seed}, ${schedule.mode}, page ${result.pageId}, ${result.ms} ms`,
    ...(extra.rate ? [`fails the same way in ${extra.rate.failed} of ${extra.rate.of} runs`] : []),
    `start ${JSON.stringify(schedule.start)}`,
    ...schedule.steps.map(describeStep),
    '',
    `${result.violation?.kind}: ${result.violation?.detail}`,
    '',
    ...result.log,
    ...Object.entries(result.stderr).flatMap(([server, text]) => ['', `--- stderr of ${server}`, text]),
  ];
  fs.writeFileSync(`${name}.log`, `${lines.join('\n')}\n`);
  return `${name}.json`;
}
