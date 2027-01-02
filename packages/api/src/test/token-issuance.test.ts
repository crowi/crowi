/**
 * Every web session must be minted through `service/interactive-auth.ts`, or a
 * path could hand one out without the second-factor gate.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SOURCE_ROOT = path.resolve(__dirname, '..');
const ISSUER_FILE = 'service/interactive-auth.ts';
/** Runs only in the server processes the collaboration tests start. */
const TEST_SUPPORT_FILE = path.join(SOURCE_ROOT, 'collab/realtime-fuzz-test-support.ts');
const ISSUER_FUNCTIONS = ['completeInteractiveAuth', 'reissueSession'];

const productionFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return full === path.join(SOURCE_ROOT, 'test') ? [] : productionFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && full !== TEST_SUPPORT_FILE ? [full] : [];
  });

const calleeName = (node: ts.CallExpression): string | undefined => {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
};

interface IssueCall {
  file: string;
  enclosing: string | undefined;
  assuranceKeys: string[];
}

function findIssueCalls(): IssueCall[] {
  const calls: IssueCall[] = [];
  for (const file of productionFiles(SOURCE_ROOT)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('generateTokens')) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node, enclosing: string | undefined) => {
      const inside = ts.isFunctionDeclaration(node) && node.name ? node.name.text : enclosing;
      if (ts.isCallExpression(node) && calleeName(node) === 'generateTokens') {
        const assurance = node.arguments[1];
        const assuranceKeys =
          assurance && ts.isObjectLiteralExpression(assurance) ? assurance.properties.map((property) => property.name?.getText(source) ?? '') : [];
        calls.push({ file: path.relative(SOURCE_ROOT, file).split(path.sep).join('/'), enclosing: inside, assuranceKeys });
      }
      ts.forEachChild(node, (child) => visit(child, inside));
    };
    visit(source, undefined);
  }
  return calls;
}

describe('web session issuance', () => {
  const calls = findIssueCalls();

  it('calls generateTokens only inside the two issuing functions, with how and when the session signed in', () => {
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.file).toBe(ISSUER_FILE);
      expect(ISSUER_FUNCTIONS).toContain(call.enclosing);
      expect(call.assuranceKeys).toEqual(['amr', 'authTime']);
    }
  });
});
