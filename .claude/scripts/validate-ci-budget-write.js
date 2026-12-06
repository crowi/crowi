#!/usr/bin/env node

/**
 * PreToolUse Hook for Write / Edit
 *
 * Refuses a Write/Edit that loosens the CI time budget (.github/ci-budget.json):
 * raising a limit, adding or raising a file allowance, adding an approver.
 * Those limits are deliberate, and when CI hits one the quickest edit is to
 * raise it, which is the drift the budget exists to stop. Loosening is the
 * maintainer's decision and lands with their approval line (CI checks it).
 * Tightening the budget is allowed.
 *
 * The loosening rule is the one CI applies: scripts/ci-budget.mjs.
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BUDGET_RE = /(^|\/)\.github\/ci-budget\.json$/;

function applyEdit(current, { old_string: oldString, new_string: newString, replace_all: replaceAll }) {
  if (typeof oldString !== 'string' || typeof newString !== 'string') return null;
  return replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, () => newString);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', async () => {
  let budgetPath;
  let nextText;
  let currentText;
  try {
    const hookInput = JSON.parse(input);
    const filePath = path.normalize(hookInput.tool_input?.file_path || '').split(path.sep).join('/');
    if (!BUDGET_RE.test(filePath)) process.exit(0);
    budgetPath = filePath;
    if (!fs.existsSync(budgetPath)) process.exit(0);
    currentText = fs.readFileSync(budgetPath, 'utf8');
    nextText =
      hookInput.tool_name === 'Write' ? hookInput.tool_input?.content : applyEdit(currentText, hookInput.tool_input ?? {});
  } catch {
    // Fail open on unexpected hook input, matching the other hooks here.
    process.exit(0);
  }

  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const budget = await import(pathToFileURL(path.join(projectDir, 'scripts/ci-budget.mjs')).href);
  let next = null;
  try {
    next = typeof nextText === 'string' ? JSON.parse(nextText) : null;
  } catch {}
  const loosened = budget.loosenings(JSON.parse(currentText), next);
  if (loosened.length === 0) process.exit(0);

  console.error(
    JSON.stringify({
      decision: 'block',
      reason:
        `This edit loosens the CI time budget (${budgetPath}):\n- ${loosened.join('\n- ')}\n\n` +
        `${budget.GUIDANCE}\n\nDo not work around this hook. If you believe a limit has to go up, stop and ask the user; they make that change themselves.`,
    }),
  );
  process.exit(2);
});
