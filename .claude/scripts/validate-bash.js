#!/usr/bin/env node

/**
 * PreToolUse Hook for Bash
 * 危険なコマンドをブロック
 */

const DANGEROUS_PATTERNS = [
  /rm\s+(-rf?|--recursive)\s+[\/~]/,
  /sudo\s+/,
  /chmod\s+777/,
  />\s*\/etc\//,
  /curl.*\|\s*(ba)?sh/,
  /wget.*\|\s*(ba)?sh/,
];

// Shell writes to the CI time budget. A shell command's result cannot be
// checked for loosening the way validate-ci-budget-write.js checks an edit,
// so every write is refused here; tightening goes through the Edit tool.
const CI_BUDGET_WRITE_PATTERNS = [
  />>?\s*['"]?\S*ci-budget\.json/,
  /\btee\b[^|;&]*ci-budget\.json/,
  /\bsed\b[^|;&]*\s-i[^|;&]*ci-budget\.json/,
  /\bperl\b[^|;&]*\s-\w*i[^|;&]*ci-budget\.json/,
  /\b(mv|rm|truncate)\b[^|;&]*ci-budget\.json/,
  // cp only as the destination (the last argument): copying it out is a read.
  /\bcp\b[^|;&]*\s['"]?\S*ci-budget\.json['"]?\s*($|[|;&])/,
  /\bgit\s+(checkout|restore)\b[^|;&]*ci-budget\.json/,
  /writeFileSync[^;]*ci-budget\.json/,
];

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  try {
    const hookInput = JSON.parse(input);
    const command = hookInput.tool_input?.command || '';
    
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(command)) {
        // Exit code 2 = block
        console.error(JSON.stringify({
          decision: 'block',
          reason: `Dangerous command blocked: ${command}`
        }));
        process.exit(2);
      }
    }
    
    if (CI_BUDGET_WRITE_PATTERNS.some((pattern) => pattern.test(command))) {
      console.error(JSON.stringify({
        decision: 'block',
        reason:
          'Shell writes to the CI time budget (.github/ci-budget.json) are refused. Its limits are deliberate: ' +
          'when CI hits one, make the tests cheaper instead of raising it (`node scripts/ci-budget.mjs guidance`). ' +
          'To tighten the budget, use the Edit tool. Raising a limit is the user\'s decision: stop and ask them.',
      }));
      process.exit(2);
    }

    // Allow
    process.exit(0);
  } catch (error) {
    // エラー時は許可
    process.exit(0);
  }
});
