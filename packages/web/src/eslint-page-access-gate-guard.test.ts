// @vitest-environment node
/**
 * Drives the REAL `packages/web/eslint.config.mjs` through the ESLint Node API: page actions are gated through
 * `usePageLevelGate` / `PageLevelGatedMenuItem`, so a component outside the allowed readers may not import the access
 * summary and compare levels on its own.
 */
import path from 'node:path';
import { ESLint, type Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const WEB_ROOT = path.join(__dirname, '..');
const COMPONENT = path.join(WEB_ROOT, 'src', 'components', 'page-view', '__page-access-gate-fixture__.tsx');
const GATE = path.join(WEB_ROOT, 'src', 'lib', 'use-page-level-gate.ts');

let eslint: ESLint;

beforeAll(async () => {
  eslint = new ESLint({ cwd: WEB_ROOT });
  await lintAt("import { cn } from '@/lib/utils';\nvoid cn;\n", COMPONENT);
}, 30_000);

async function lintAt(code: string, filePath: string): Promise<Linter.LintMessage[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => m.ruleId === 'no-restricted-imports');
}

describe('page access gate lint guard (packages/web/eslint.config.mjs)', () => {
  it.each([
    "import { usePageAccessSummary } from '@/lib/use-page-access';\nvoid usePageAccessSummary;\n",
    "import { fetchPageAccessSummary } from '../../lib/use-page-access';\nvoid fetchPageAccessSummary;\n",
    "import { usePageAccessCycle } from '@/lib/use-page-access';\nvoid usePageAccessCycle;\n",
  ])('flags a component reading the access summary directly: %s', async (code) => {
    const messages = await lintAt(code, COMPONENT);
    expect(messages).toHaveLength(1);
    expect(messages[0].severity).toBe(2);
  });

  it('lets the gate read the summary', async () => {
    expect(await lintAt("import { usePageAccessSummary } from './use-page-access';\nvoid usePageAccessSummary;\n", GATE)).toHaveLength(0);
  });

  it('does not flag the gate, or the rest of use-page-access', async () => {
    const code =
      "import { usePageLevelGate } from '@/lib/use-page-level-gate';\nimport { isPortalPagePath } from '@/lib/use-page-access';\nvoid usePageLevelGate;\nvoid isPortalPagePath;\n";
    expect(await lintAt(code, COMPONENT)).toHaveLength(0);
  });

  it('still flags a direct Radix import in an allowed reader (the override keeps the Radix pattern)', async () => {
    expect(await lintAt("import { Dialog } from '@radix-ui/react-dialog';\nvoid Dialog;\n", GATE)).toHaveLength(1);
  });
});
