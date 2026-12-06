import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * RFC-0026 §13 C-1 source gate.
 *
 * A page body is author-controlled HTML rendered in the same document as
 * the application, and it may carry any id the body policy lets through
 * (heading slugs, which can equal any fixed name). Application code
 * therefore never finds its own elements by a document-wide id or name:
 * focus and scroll go through React refs, labels through `useId`. This
 * test scans production source and fails when a document-level id lookup
 * comes back, or when one of the dialogs / labels that share the page
 * with a body gets a fixed id reference again.
 *
 * Body ids are resolved inside the body boundary only
 * (`findPageContentElementById`), which is an element-scoped lookup and
 * not flagged.
 */

const SRC_ROOT = path.resolve(__dirname, '..');

const LOOKUP_METHODS = new Set(['getElementById', 'getElementsByName', 'querySelector', 'querySelectorAll']);
const ID_REFERENCE_ATTRIBUTES = new Set(['id', 'htmlFor', 'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-activedescendant']);

/** Files whose dialogs / labels are mounted next to a page body (C-1 targets). */
const CHROME_FILES = [
  'components/page-view/rename-dialog.tsx',
  'components/page-view/delete-page-dialog.tsx',
  'components/editor/session-reauth-modal.tsx',
  'components/admin/user-action-dialogs.tsx',
  'app/(admin)/admin/roles/page.tsx',
  'app/(auth)/layout.tsx',
  'app/(admin)/layout.tsx',
  'components/skip-link.tsx',
  'components/page-sidebar/sidebar-flyout.tsx',
  'components/page-comments/page-comments.tsx',
  'components/page-view/backlink-list.tsx',
  'components/page-view/attachment-list.tsx',
  'components/page-view/attachment-usage-view.tsx',
  'components/page-view/page-content.tsx',
  'components/page-view/page-toc.tsx',
];

export interface ChromeIdFinding {
  line: number;
  kind: 'document-lookup' | 'fixed-idref';
  text: string;
}

function isDocumentExpression(node: ts.Expression, aliases: ReadonlySet<string>): boolean {
  const expr = skipParens(node);
  if (ts.isIdentifier(expr)) return expr.text === 'document' || aliases.has(expr.text);
  if (ts.isPropertyAccessExpression(expr) || ts.isPropertyAccessChain(expr)) {
    if (expr.name.text !== 'document') return false;
    const target = skipParens(expr.expression);
    return ts.isIdentifier(target) && (target.text === 'window' || target.text === 'globalThis' || target.text === 'self');
  }
  return false;
}

function skipParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

function calledMethod(callee: ts.Expression): { target: ts.Expression; name: string } | null {
  const expr = skipParens(callee);
  if (ts.isPropertyAccessExpression(expr)) return { target: expr.expression, name: expr.name.text };
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    return { target: expr.expression, name: expr.argumentExpression.text };
  }
  return null;
}

/** A selector argument is acceptable only when it is a literal with no id part. */
function isIdFreeSelector(arg: ts.Expression | undefined): boolean {
  if (!arg) return false;
  if (ts.isStringLiteralLike(arg)) return !/#|\[\s*id\s*[~|^$*]?=/i.test(arg.text);
  if (ts.isTemplateExpression(arg)) {
    const parts = [arg.head.text, ...arg.templateSpans.map((span) => span.literal.text)];
    return parts.every((part) => !/#|\[\s*id\s*[~|^$*]?=/i.test(part));
  }
  return false;
}

function isFixedIdValue(expr: ts.Expression): boolean {
  const value = skipParens(expr);
  if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return true;
  if (ts.isIdentifier(value)) return /^[A-Z][A-Z0-9_]*$/.test(value.text);
  if (ts.isPropertyAccessExpression(value)) return /^[A-Z][A-Z0-9_]*$/.test(value.name.text);
  return false;
}

/** Scan one source text. Exported shape for the detector's own tests below. */
export function findForbiddenChromeIdLookups(source: string, fileName = 'snippet.tsx', checkIdRefs = false): ChromeIdFinding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings: ChromeIdFinding[] = [];
  const aliases = new Set<string>();
  const report = (node: ts.Node, kind: ChromeIdFinding['kind']) => {
    findings.push({ line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind, text: node.getText(sf).slice(0, 120) });
  };

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && isDocumentExpression(node.initializer, aliases)) {
      if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const key =
            element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : '';
          if (LOOKUP_METHODS.has(key)) report(element, 'document-lookup');
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const method = calledMethod(node.expression);
      if (method && LOOKUP_METHODS.has(method.name) && isDocumentExpression(method.target, aliases)) {
        const selectorMethod = method.name === 'querySelector' || method.name === 'querySelectorAll';
        if (!selectorMethod || !isIdFreeSelector(node.arguments[0])) report(node, 'document-lookup');
      }
    }
    if (checkIdRefs && ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && ID_REFERENCE_ATTRIBUTES.has(node.name.text) && node.initializer) {
      const init = node.initializer;
      if (ts.isStringLiteral(init)) report(node, 'fixed-idref');
      else if (ts.isJsxExpression(init) && init.expression && isFixedIdValue(init.expression)) report(node, 'fixed-idref');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings;
}

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__fixtures__' || entry.name === 'test-utils' || entry.name === 'node_modules') continue;
      out.push(...productionFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test(-d)?\.tsx?$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

describe('application chrome id gate (RFC-0026 §13 C-1)', () => {
  it('no production source looks up an element by a document-wide id or name', () => {
    const findings: string[] = [];
    for (const file of productionFiles(SRC_ROOT)) {
      for (const finding of findForbiddenChromeIdLookups(readFileSync(file, 'utf8'), file)) {
        findings.push(`${path.relative(SRC_ROOT, file)}:${finding.line} ${finding.text}`);
      }
    }
    expect(findings).toEqual([]);
  });

  it('dialogs and labels that share the page with a body use generated ids, never fixed id references', () => {
    const findings: string[] = [];
    for (const rel of CHROME_FILES) {
      const file = path.join(SRC_ROOT, rel);
      for (const finding of findForbiddenChromeIdLookups(readFileSync(file, 'utf8'), file, true)) {
        findings.push(`${rel}:${finding.line} ${finding.text}`);
      }
    }
    expect(findings).toEqual([]);
  });

  describe('the detector itself', () => {
    it.each([
      ["document.getElementById('main-content')?.focus();", 'direct'],
      ["const d = document; d.getElementById('x');", 'alias'],
      ["const { getElementById } = document; getElementById('x');", 'destructured'],
      ["document['getElementById']('x');", 'computed access'],
      ["window.document.getElementsByName('grant');", 'window.document'],
      ["document.querySelector('#rename-new-path');", 'id selector'],
      ["document.querySelectorAll('[id=x]');", 'id attribute selector'],
      ['const ID = "x"; document.getElementById(ID);', 'fixed constant'],
      ['document.querySelector(selector);', 'dynamic selector'],
    ])('flags %s (%s)', (snippet) => {
      expect(findForbiddenChromeIdLookups(snippet)).not.toEqual([]);
    });

    it.each([
      ['mainRef.current?.focus();', 'ref'],
      ['root.querySelector(`[id="${id}"]`);', 'element-scoped body lookup'],
      ['document.querySelector(`[data-crowi-content-boundary="document"]`);', 'non-id document selector'],
      ['const el = useRef<HTMLInputElement>(null); el.current?.select();', 'owned ref'],
    ])('accepts %s (%s)', (snippet) => {
      expect(findForbiddenChromeIdLookups(snippet)).toEqual([]);
    });

    it('flags fixed id references in JSX and accepts generated ones', () => {
      const bad = [
        '<Label htmlFor="rename-new-path" />',
        '<input id="reauth-email" />',
        '<section aria-labelledby={SCROLL_TARGETS.BACKLINKS} />',
        '<h2 id={MAIN_CONTENT_ID} />',
        '<div aria-describedby={`x-desc`} />',
      ];
      for (const snippet of bad) expect(findForbiddenChromeIdLookups(`const a = ${snippet};`, 'x.tsx', true), snippet).not.toEqual([]);
      const good = ['<Label htmlFor={newPathId} />', '<input id={emailId} />', '<section aria-labelledby={headingId} />'];
      for (const snippet of good) expect(findForbiddenChromeIdLookups(`const a = ${snippet};`, 'x.tsx', true), snippet).toEqual([]);
    });
  });
});
