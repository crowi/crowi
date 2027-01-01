import { DOMParser } from '@xmldom/xmldom';
import { moveInlineStylesToRules } from './finish-svg';
import { MermaidRenderPool } from './render-engine';
import { sanitizeMermaidSvg } from './sanitize-svg';

function parse(svg: string): Element {
  return new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement as unknown as Element;
}

/** The declarations the generated rules give to the first element matching `tag` and `text`. */
function movedStyle(root: Element, el: Element): string {
  const css = Array.from(root.getElementsByTagName('style'))
    .map((style) => style.textContent ?? '')
    .join('');
  return (el.getAttribute('class') ?? '')
    .split(/\s+/)
    .map((name) => new RegExp(`\\.${name}\\{([^}]*)\\}`).exec(name.startsWith('crowi-inline-') ? css : '')?.[1] ?? '')
    .join('');
}

describe('diagrams after sanitizing', () => {
  const pool = new MermaidRenderPool({ poolSize: 1 });
  afterAll(() => pool.shutdown());

  const render = async (source: string): Promise<Element> => {
    const result = sanitizeMermaidSvg(await pool.render(source));
    if (!result.ok) throw new Error('sanitizer rejected the diagram');
    return parse(result.svg);
  };
  const byText = (root: Element, tag: string, text: string) => {
    const el = Array.from(root.getElementsByTagName(tag)).find((candidate) => candidate.textContent?.trim() === text);
    if (!el) throw new Error(`no <${tag}> with "${text}"`);
    return el;
  };
  const byClass = (root: Element, tag: string, name: string) =>
    Array.from(root.getElementsByTagName(tag)).filter((el) => (el.getAttribute('class') ?? '').split(/\s+/).includes(name));
  const num = (el: Element, name: string) => Number(el.getAttribute(name));

  it('keeps actor names centred in their box', async () => {
    const root = await render('sequenceDiagram\n  participant U as 利用者\n  U->>U: 保存');
    expect(movedStyle(root, byText(root, 'text', '利用者'))).toContain('text-anchor:middle');
  }, 30_000);

  it('does not fill the arrow of a message an actor sends to itself', async () => {
    const root = await render('sequenceDiagram\n  A->>A: again');
    expect(movedStyle(root, byClass(root, 'path', 'messageLine0')[0])).toContain('fill:none');
  }, 30_000);

  it('keeps the colors an author gives a flowchart node', async () => {
    const root = await render('flowchart LR\n  A --> B\n  style A fill:#fcc,stroke:#c00');
    const styles = byClass(root, 'rect', 'label-container').map((el) => movedStyle(root, el));
    expect(styles).toContainEqual('fill:#fcc !important;stroke:#c00 !important;');
  }, 30_000);

  it('keeps pie legend colors and makes room for the whole legend', async () => {
    const root = await render('pie showData\n  "A rather long name for a slice" : 42\n  "Cats" : 58');
    const [legend] = byClass(root, 'g', 'legend');
    expect(movedStyle(root, legend.getElementsByTagName('rect')[0])).toMatch(/fill:rgb\(/);
    const width = Number(root.getAttribute('viewBox')?.split(' ')[2]);
    // 450 is the pie itself; the legend starts to the right of it.
    expect(width).toBeGreaterThan(450 + 'A rather long name for a slice [42]'.length * 7);
  }, 30_000);

  it('does not paint a journey section title in the color of its box', async () => {
    const root = await render('journey\n  section Morning\n    Make tea: 5: Me');
    expect(byText(root, 'text', 'Morning').getAttribute('class')).not.toContain('section-type-');
  }, 30_000);

  it.each([
    'とても長い日本語の注記で折り返しを確認するための文章です',
    'とても長い日本語の注記です。'.repeat(6),
  ])('fits a note over two actors around its text and inside the image: %s', async (text) => {
    const root = await render(`sequenceDiagram\n  participant U as 利用者\n  participant S as サーバー\n  Note over U,S: ${text}`);
    const [note] = byClass(root, 'rect', 'note');
    const label = byText(root, 'text', text);
    const [x, width] = [num(note, 'x'), num(note, 'width')];
    expect(width).toBeGreaterThanOrEqual(text.length * 16);
    expect(x + width / 2).toBeCloseTo(num(label, 'x'), 0);
    const [minX, , viewWidth] = (root.getAttribute('viewBox') ?? '').split(' ').map(Number);
    expect(minX).toBeLessThanOrEqual(x);
    expect(minX + viewWidth).toBeGreaterThanOrEqual(x + width);
  }, 30_000);

  it('leaves a note that already has room as Mermaid sized it', async () => {
    const root = await render('sequenceDiagram\n  participant A\n  participant B\n  Note over A,B: ok');
    // Two actors 200 apart plus the 50 Mermaid adds around them.
    expect(num(byClass(root, 'rect', 'note')[0], 'width')).toBe(250);
  }, 30_000);
});

describe('moveInlineStylesToRules', () => {
  const rulesFor = (style: string): string => {
    const root = parse('<svg xmlns="http://www.w3.org/2000/svg" id="d"><rect/></svg>');
    const rect = root.getElementsByTagName('rect')[0];
    rect.setAttribute('style', style);
    moveInlineStylesToRules(root);
    return movedStyle(root, rect);
  };

  it('moves listed properties, with their priority', () => {
    expect(rulesFor('fill: rgb(1, 2, 3); stroke-dasharray: 3, 3; font-size: 20px !important')).toBe(
      'fill:rgb(1, 2, 3);stroke-dasharray:3, 3;font-size:20px !important;',
    );
  });

  it.each([
    'background: red',
    'position: fixed',
    '--x: red',
    'undefined',
    'fill: url(https://evil.example/a.svg)',
    'fill: url(#local)',
    'fill: u\\72l(https://evil.example/a.svg)',
    'fill: image-set("https://evil.example/a.png" 1x)',
    'fill: var(--x)',
    'fill: red}*{background:red',
    'fill: red/**/',
    'fill: "red"',
    'fill: <b>',
    'fill: @import',
    'constructor: red',
  ])('ignores %s', (style) => {
    expect(rulesFor(style)).toBe('');
  });

  it('gives elements with the same style one shared rule', () => {
    const root = parse('<svg xmlns="http://www.w3.org/2000/svg" id="d"><rect style="fill:red"/><rect class="a" style="fill: red"/></svg>');
    moveInlineStylesToRules(root);
    expect(Array.from(root.getElementsByTagName('rect')).map((el) => el.getAttribute('class'))).toEqual(['crowi-inline-0', 'a crowi-inline-0']);
    expect(root.getElementsByTagName('style')[0].textContent).toBe('#d#d .crowi-inline-0{fill:red;}');
  });
});
