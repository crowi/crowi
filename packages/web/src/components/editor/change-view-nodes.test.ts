// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CHANGE_MARKER_PREFIX, type ChangeMarker, changeMarkerId, changeViewRenderer, parseChangeMarker } from './change-view-nodes';
import { renderMdastToReactResult } from './render-mdast';

const NONCE = 'a'.repeat(32);
/** An author cannot know a render's nonce; this is the best a forged id can do. */
const FORGED = `${CHANGE_MARKER_PREFIX}${'0'.repeat(32)}`;

const text = (value: string) => ({ type: 'text', value });
const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children });
const html = (value: string, generated = false) => ({ type: 'html', value, ...(generated ? { data: { g: 1 } } : {}) });
const heading = (value: string, id?: string) => ({
  type: 'heading',
  depth: 2,
  ...(id ? { data: { hProperties: { id } } } : {}),
  children: [text(value)],
});
const block = (kind: string, blockIndex: number, ...children: unknown[]) => ({ type: 'crowiChangeBlock', kind, blockIndex, children });
const part = (side: string, blockIndex: number, ...children: unknown[]) => ({ type: 'crowiChangePart', side, blockIndex, children });
const old = (blockIndex: number, ...children: unknown[]) => ({ type: 'crowiChangeOld', blockIndex, children });
const slot = (blockIndex: number) => ({ type: 'crowiChangeSlot', blockIndex });
const fold = (blockIndex: number) => ({ type: 'crowiChangeFold', blockIndex });
const placeholder = (blockIndex: number) => ({ type: 'crowiChangePlaceholder', kind: 'diagram', blockIndex });
const ins = (...children: unknown[]) => ({ type: 'crowiChangeIns', data: { hName: 'ins' }, children });
const del = (...children: unknown[]) => ({ type: 'crowiChangeDel', data: { hName: 'del' }, children });

type Policy = 'strict' | 'relaxed';
const POLICIES: Policy[] = ['strict', 'relaxed'];

function render(children: unknown[], policy: Policy = 'strict', withChangeView = true) {
  const result = renderMdastToReactResult(
    { type: 'root', children },
    { components: {}, policy, sectionWrap: true, ...(withChangeView ? { changeView: changeViewRenderer } : {}) },
  );
  return { status: result.status, markup: result.status === 'ok' ? renderToStaticMarkup(result.node) : '' };
}

describe('change view nodes', () => {
  const markers: ChangeMarker[] = [
    { type: 'block', kind: 'changed', blockIndex: 3, serial: 0 },
    { type: 'part', side: 'old', blockIndex: 3, serial: 1 },
    { type: 'fold', blockIndex: 4, serial: 2 },
    { type: 'ph', kind: 'diagram', blockIndex: 3, serial: 3 },
    { type: 'mark', mark: 'del', serial: 4 },
    { type: 'end', serial: 4 },
    { type: 'old', blockIndex: 3, serial: 5 },
    { type: 'slot', blockIndex: 3, serial: 6 },
  ];

  it('reads back exactly the ids it writes, for its own nonce', () => {
    for (const marker of markers) expect(parseChangeMarker(changeMarkerId(NONCE, marker), NONCE)).toEqual(marker);
    expect(new Set(markers.map((marker) => changeMarkerId(NONCE, marker))).size).toBe(markers.length);
    expect(parseChangeMarker(changeMarkerId('b'.repeat(32), markers[0]), NONCE)).toBeNull();
    for (const rest of ['block_unchanged_1_1', 'part_middle_1_1', 'fold_1', 'ph_image_1_1', 'mark_s_1', 'end_01', 'old_1_1_1', 'slot_-1_1', 'other_1']) {
      expect(parseChangeMarker(`${CHANGE_MARKER_PREFIX}${NONCE}_${rest}`, NONCE)).toBeNull();
    }
    expect(parseChangeMarker(undefined, NONCE)).toBeNull();
  });

  it.each(POLICIES)('turns the synthetic nodes into crowi-change elements without leaving an id (%s)', (policy) => {
    const { status, markup } = render(
      [
        block('changed', 0, part('old', 0, slot(0)), part('new', 0, paragraph(text('now')))),
        fold(1),
        block('deleted', 2, slot(2)),
        old(0, paragraph(text('before'))),
        old(2, placeholder(2), placeholder(2)),
      ],
      policy,
    );
    expect(status).toBe('ok');
    expect(markup).not.toContain(CHANGE_MARKER_PREFIX);
    expect(markup).toContain('<crowi-change-block kind="changed" index="0"');
    expect(markup).toContain('<crowi-change-part side="new" index="0"');
    expect(markup).toContain('<crowi-change-fold index="1"');
    expect(markup.match(/<crowi-change-placeholder kind="diagram"/g)).toHaveLength(2);
    const serials = [...markup.matchAll(/serial="(\d+)"/g)].map((match) => match[1]);
    expect(new Set(serials).size).toBe(serials.length);
  });

  it.each(POLICIES)('leaves an author element with a marker-like id alone and drops crowi-change elements (%s)', (policy) => {
    const { status, markup } = render(
      [
        block('added', 0, paragraph(text('new'))),
        html(`<div id="${FORGED}_block_added_0_0">forged</div>`),
        html('<crowi-change-block kind="added" data-ch="1">element</crowi-change-block>'),
        html('<div data-ch="1">attribute</div>'),
      ],
      policy,
    );
    expect(status).toBe('ok');
    expect(markup).toContain(`<div id="${FORGED}_block_added_0_0">forged</div>`);
    expect(markup.match(/<crowi-change-block/g)).toHaveLength(1);
    expect(markup).not.toContain('data-ch');
  });

  it.each(POLICIES)("keeps the author's strikethrough apart from the removal mark (%s)", (policy) => {
    const ast = [block('changed', 0, paragraph({ type: 'delete', children: [text('struck')] }, del(text('gone')), ins(text('came'))))];
    const { markup } = render(ast, policy);
    expect(markup).toContain('<s>struck</s><del>gone</del><ins>came</ins>');
  });

  it('keeps ~~x~~ a del element without a change view', () => {
    const { markup } = render([paragraph({ type: 'delete', children: [text('struck')] })], 'strict', false);
    expect(markup).toContain('<del>struck</del>');
  });

  const broken: Array<[string, unknown[]]> = [
    ['a block that closes its wrapper and goes on', [block('added', 0, html('</div>'), paragraph(text('after')))]],
    ['a stray closing tag alone', [block('added', 0, html('</div>'))]],
    ['an unclosed div followed by another block', [block('added', 0, html('<div>')), paragraph(text('unchanged'))]],
    ['only the removed side broken', [block('deleted', 0, slot(0)), old(0, html('</div>'), paragraph(text('removed')))]],
    [
      'only the current side broken',
      [block('changed', 0, part('old', 0, slot(0)), part('new', 0, html('</div>'), paragraph(text('now')))), old(0, paragraph(text('before')))],
    ],
    ['a mark inside a select', [block('changed', 0, paragraph(html('<select>'), ins(text('came')), html('</select>')))]],
    [
      'a link inside an author link',
      [
        block(
          'changed',
          0,
          paragraph(html('<a href="https://a.example/">'), ins({ type: 'link', url: 'https://b.example/', children: [text('came')] }), html('</a>')),
        ),
      ],
    ],
  ];
  it.each(broken.flatMap(([name, ast]) => POLICIES.map((policy) => [name, policy, ast] as const)))('refuses %s (%s)', (_name, policy, ast) => {
    expect(render(ast, policy).status).toBe('failed');
  });

  const intact: Array<[string, unknown[]]> = [
    ['a closed aligned div', [block('added', 0, html('<div align="center">centred</div>')), paragraph(text('next'))]],
    ['an unclosed details alone', [block('added', 0, html('<details>')), paragraph(text('next'))]],
    ['a closed b inside a mark', [block('changed', 0, paragraph(ins(html('<b>'), text('bold'), html('</b>'))))]],
    [
      'a list, a table and code',
      [
        block('changed', 0, {
          type: 'list',
          ordered: false,
          spread: false,
          children: [{ type: 'listItem', spread: false, children: [paragraph(ins(text('item')))] }],
        }),
        block('changed', 1, {
          type: 'table',
          children: [{ type: 'tableRow', children: [{ type: 'tableCell', children: [del(text('a')), ins(text('b'))] }] }],
        }),
        block('added', 2, { type: 'code', value: 'const a = 1;' }),
        block('added', 3, html('<pre class="shiki"><code>const b = 2;</code></pre>', true)),
      ],
    ],
    ['a forged end marker in the content', [block('added', 0, html(`<div id="${FORGED}_end_0"></div>`), paragraph(text('after'))), paragraph(text('next'))]],
  ];
  it.each(intact.flatMap(([name, ast]) => POLICIES.map((policy) => [name, policy, ast] as const)))('accepts %s (%s)', (_name, policy, ast) => {
    const { status, markup } = render(ast, policy);
    expect(status).toBe('ok');
    // The end markers and every marker id of the render are gone; only the forged one may remain.
    expect(markup.replaceAll(FORGED, '')).not.toContain(CHANGE_MARKER_PREFIX);
    expect(markup).not.toMatch(/<(div|span)><\/\1>/);
  });

  it.each(POLICIES)('parses removed content last, puts it back and takes no id from the current content (%s)', (policy) => {
    const { status, markup } = render(
      [
        block('deleted', 0, slot(0)),
        block('added', 1, heading('Current', 'same'), html('<h3 id="raw">current raw</h3>')),
        paragraph(text('tail')),
        old(0, heading('Removed', 'same'), html('<h3 id="raw">removed raw</h3><a name="n">anchor</a>')),
      ],
      policy,
    );
    expect(status).toBe('ok');
    expect(markup.indexOf('removed raw')).toBeLessThan(markup.indexOf('current raw'));
    expect(markup).toContain('<h2 id="same">Current</h2>');
    expect(markup).toContain('<h3 id="raw">current raw</h3>');
    expect(markup.match(/id="(same|raw)"/g)).toHaveLength(2);
    expect(markup).not.toContain('name="n"');
    expect(markup).not.toContain('crowi-change-old');
    expect(markup).not.toContain('crowi-change-slot');
  });

  it.each([
    'change-view-nodes',
    'feed-change',
    'use-page-change',
    'feed-change-view',
  ])('is loaded by the shared renderers for its types only (%s)', (module) => {
    for (const file of ['render-mdast.ts', '../page-view/page-body.tsx']) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      const imports = source.match(new RegExp(`^(import|export)[^;]*?['"][^'"]*/${module}['"]`, 'gm')) ?? [];
      for (const statement of imports) expect(statement).toMatch(/^import type /);
    }
  });
});
