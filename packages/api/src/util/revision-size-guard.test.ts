import { AST_INPUT_LIMIT_BYTES, SIDECAR_KEYS } from '@crowi/api-contract';
import { mongo } from 'mongoose';
import { applyRevisionAstBudget, REVISION_BSON_BUDGET_BYTES, REVISION_FIXED_HEADROOM_BYTES, validateRevisionBodyMetaBudget } from './revision-size-guard';

/**
 * RFC-0023 §10 — save-time revision size guard. The invariant under
 * test: the guard measures the WHOLE document (body + meta + yjsUpdate
 * + AST + fixed headroom), and stripping sidecars largest-first
 * restores today's byte-identical shape — no page that saves today can
 * become unsavable because of sidecars.
 */

const htmlWithSidecar = (value: string, sidecarKey: string, payload: unknown) => ({
  type: 'html',
  value,
  data: { [sidecarKey]: payload },
});

const plainHtml = (value: string) => ({ type: 'html', value });

const noopWarn = () => undefined;

describe('applyRevisionAstBudget', () => {
  it('leaves an in-budget document untouched (sidecars intact, zero strips)', () => {
    const ast = { type: 'root', children: [htmlWithSidecar('<pre>x</pre>', 'crowiCode', { lang: 'ts', value: 'x', tokens: [] })] };
    const out = applyRevisionAstBudget({ renderedAst: ast, body: '# small' }, noopWarn);
    expect(out.strippedCount).toBe(0);
    expect((ast.children[0].data as Record<string, unknown>).crowiCode).toBeDefined();
  });

  it('(a) the whole-document measurement is what trips: AST alone under 8MB, but body+yjsUpdate push past the 15MB budget → sidecars strip and the save shape survives', () => {
    // AST ≈ 2MB of sidecar + tiny html — far under AST_INPUT_LIMIT_BYTES.
    const bigSidecar = { tex: 't'.repeat(2 * 1024 * 1024), display: true };
    const ast = { type: 'root', children: [htmlWithSidecar('<div>math</div>', 'crowiMath', bigSidecar), plainHtml('<p>keep</p>')] };
    // body + yjsUpdate occupy ~12.5MB; with 1MB headroom the total sits
    // over the 15MB budget ONLY because of the sidecar bytes.
    const body = 'b'.repeat(10 * 1024 * 1024);
    const yjsUpdateBytes = Math.floor(2.5 * 1024 * 1024);
    const warn = jest.fn();
    const out = applyRevisionAstBudget({ renderedAst: ast, body, yjsUpdateBytes }, warn);
    expect(out.strippedCount).toBe(1);
    // (c) stripped node is byte-identical to the plain (pre-RFC-0023) html node.
    expect(ast.children[0]).toEqual(plainHtml('<div>math</div>'));
    expect(ast.children[1]).toEqual(plainHtml('<p>keep</p>'));
    expect(out.estimatedBytesAfter).toBeLessThanOrEqual(REVISION_BSON_BUDGET_BYTES);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('stripped 1 sidecar');
  });

  it('(b) an AST alone above the 8MB input limit strips even when the whole document would fit', () => {
    const hugeSidecar = { tex: 't'.repeat(9 * 1024 * 1024), display: true };
    const ast = { type: 'root', children: [htmlWithSidecar('<div>m</div>', 'crowiMath', hugeSidecar)] };
    const out = applyRevisionAstBudget({ renderedAst: ast, body: 'tiny' }, noopWarn);
    expect(out.strippedCount).toBe(1);
    expect(ast.children[0]).toEqual(plainHtml('<div>m</div>'));
    expect(out.estimatedBytesAfter - REVISION_FIXED_HEADROOM_BYTES).toBeLessThanOrEqual(AST_INPUT_LIMIT_BYTES);
  });

  it('strips largest-first, stopping as soon as the budget holds', () => {
    const small = { tex: 's'.repeat(100), display: true };
    const large = { tex: 'L'.repeat(9 * 1024 * 1024), display: true };
    const ast = {
      type: 'root',
      children: [htmlWithSidecar('<div>small</div>', 'crowiMath', small), htmlWithSidecar('<div>large</div>', 'crowiMath', large)],
    };
    const out = applyRevisionAstBudget({ renderedAst: ast, body: '' }, noopWarn);
    expect(out.strippedCount).toBe(1);
    // The LARGE one went; the small sidecar survives.
    expect(ast.children[1]).toEqual(plainHtml('<div>large</div>'));
    expect((ast.children[0].data as Record<string, unknown>).crowiMath).toBeDefined();
  });

  it('(d) a page over budget even with zero sidecars is left to fail the way it already does — no throw, nothing else touched', () => {
    const ast = { type: 'root', children: [plainHtml(`<p>${'x'.repeat(1024)}</p>`)] };
    const body = 'b'.repeat(16 * 1024 * 1024); // over budget on its own — today's failure mode
    const before = JSON.stringify(ast);
    const out = applyRevisionAstBudget({ renderedAst: ast, body }, noopWarn);
    expect(out.strippedCount).toBe(0);
    expect(JSON.stringify(ast)).toBe(before);
  });

  it('a JSON.stringify-hostile AST strips ALL sidecars as the fail-safe and does not throw', () => {
    const poisoned: Record<string, unknown> = {
      toJSON: () => {
        throw new Error('poisoned');
      },
    };
    const ast = {
      type: 'root',
      children: [
        htmlWithSidecar('<div>a</div>', 'crowiCode', { value: 'v', tokens: [] }),
        { type: 'html', value: '<div>b</div>', data: { crowiMath: { tex: 'x', display: true }, poison: poisoned } },
      ],
    };
    const warn = jest.fn();
    expect(() => applyRevisionAstBudget({ renderedAst: ast, body: '' }, warn)).not.toThrow();
    for (const child of ast.children as Array<{ data?: Record<string, unknown> }>) {
      for (const key of SIDECAR_KEYS) {
        expect(child.data?.[key]).toBeUndefined();
      }
    }
    expect(String(warn.mock.calls[0][0])).toContain('fail-safe');
  });

  it('marks-survive-sidecar-stripping: the generated-html mark and html value stay when a sidecar is stripped', () => {
    const value = `<div>${'m'.repeat(9 * 1024 * 1024)}</div>`;
    const node = { type: 'html', value, data: { g: 1, crowiMath: { tex: 'x', display: true } } };
    const ast = { type: 'root', children: [node] };
    const warn = jest.fn();
    const out = applyRevisionAstBudget({ renderedAst: ast, body: '' }, warn);
    expect(out.strippedCount).toBe(1);
    expect(node.data).toEqual({ g: 1 });
    expect(node.value).toBe(value);
    expect(out.renderedAst).toBe(ast);
  });
});

describe('validateRevisionBodyMetaBudget', () => {
  const emptyMeta = () => ({ toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [], rawSpaceLinks: [], relativeLinks: [] });
  /** The longest body that still fits next to `meta`. */
  const maxBodyLength = (meta: ReturnType<typeof emptyMeta>) => REVISION_BSON_BUDGET_BYTES - validateRevisionBodyMetaBudget('', meta).bytes;

  it('adds the fixed headroom to the BSON size of body and empty meta', () => {
    const meta = emptyMeta();

    expect(validateRevisionBodyMetaBudget('body', meta)).toEqual({
      withinBudget: true,
      bytes: mongo.BSON.calculateObjectSize({ body: 'body', meta }) + REVISION_FIXED_HEADROOM_BYTES,
    });
  });

  it('accepts exactly the budget and rejects one byte more', () => {
    const meta = emptyMeta();
    const length = maxBodyLength(meta);

    expect(validateRevisionBodyMetaBudget('a'.repeat(length), meta)).toEqual({ withinBudget: true, bytes: REVISION_BSON_BUDGET_BYTES });
    expect(validateRevisionBodyMetaBudget('a'.repeat(length + 1), meta)).toEqual({ withinBudget: false, bytes: REVISION_BSON_BUDGET_BYTES + 1 });
  });

  it('rejects an oversized body alone and an oversized meta alone', () => {
    const huge = 'a'.repeat(REVISION_BSON_BUDGET_BYTES);

    expect(validateRevisionBodyMetaBudget(huge, emptyMeta()).withinBudget).toBe(false);
    expect(validateRevisionBodyMetaBudget('', { ...emptyMeta(), relativeLinks: [huge] }).withinBudget).toBe(false);
  });

  it('counts the array keys of the meta, not only the values', () => {
    const relativeLinks = Array.from({ length: 1000 }, () => 'x');
    const added = validateRevisionBodyMetaBudget('', { ...emptyMeta(), relativeLinks }).bytes - validateRevisionBodyMetaBudget('', emptyMeta()).bytes;

    expect(added).toBeGreaterThan(JSON.stringify(relativeLinks).length);
  });

  it('does not rewrite its input', () => {
    const meta = { ...emptyMeta(), relativeLinks: ['./a'] };
    const before = structuredClone(meta);

    validateRevisionBodyMetaBudget('body', meta);

    expect(meta).toEqual(before);
  });
});
