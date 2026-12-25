/** Drives the real `eslint.config.mjs`, so narrowing or removing the messages import guard fails here. */
import path from 'node:path';
import { ESLint, type Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const WEB_ROOT = path.join(__dirname, '..');
const FIXTURE_PATH = path.join(WEB_ROOT, 'src', 'components', '__messages-import-guard-fixture__.tsx');

let eslint: ESLint;

async function restricted(code: string, filePath = FIXTURE_PATH): Promise<Linter.LintMessage[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((message) => message.ruleId === 'no-restricted-syntax');
}

// The first lint loads the whole config and the parser, which can exceed the default timeout on a loaded machine.
beforeAll(async () => {
  eslint = new ESLint({ cwd: WEB_ROOT });
  await restricted('export {};\n');
}, 30_000);

describe('messages import lint guard', () => {
  it.each(['@paraglide/messages.js', '../paraglide/messages.js'])('flags `import { m }` from %s', async (source) => {
    const messages = await restricted(`import { m } from '${source}';\nvoid m;\n`);
    expect(messages.map((message) => message.severity)).toEqual([2]);
  });

  it('flags it in a file that has its own import restrictions', async () => {
    const filePath = path.join(WEB_ROOT, 'src', 'components', 'page-view', 'page-view.tsx');
    expect(await restricted("import { m } from '@paraglide/messages.js';\nvoid m;\n", filePath)).toHaveLength(1);
  });

  it('allows the namespace import', async () => {
    expect(await restricted("import * as m from '@paraglide/messages.js';\nvoid m;\n")).toEqual([]);
  });
});
