/**
 * Page body HTML fixtures (RFC-0026 §13 D-3 / T table / L-1).
 *
 * Producer fixtures are real producer output, captured from this checkout:
 * the renderer pipeline (`runPipeline` + `serializeMdast`, empty registry,
 * `mode: 'save'`) for the core transforms, the PlantUML plugin's
 * `createPlantUmlRenderer` against a local `plantuml/plantuml-server`, the
 * Mermaid plugin's `createMermaidRenderer`, and `renderCard` /
 * `renderFallbackCard` for link cards. KaTeX output comes from
 * `katex-capture.ts`, captured from the plugin's own `katex` with its exact
 * options. Each fixture keeps its input source and
 * capture origin; diagram fixtures exist with and without their stored
 * sidecar, and the policy must treat both the same.
 *
 * Hostile fixtures are attacks an EDIT author can store; the large
 * fixtures are deterministic generators (nothing large is committed besides
 * the KaTeX capture).
 */
import { KATEX_CAPTURE } from './katex-capture';

export type MdastNode = { type: string; [key: string]: unknown };
export type MdastRoot = { type: 'root'; children: MdastNode[] };
export interface TocEntry {
  level: number;
  text: string;
  anchorId: string;
}

export interface ProducerHtmlFixture {
  /** P table id. */
  id: string;
  /** Where the stored output came from. */
  capturedFrom: string;
  /** The author input the producer ran on. */
  source: string;
  /** Whether the stored AST carries a structured sidecar. */
  sidecar: boolean;
  ast: MdastRoot;
  toc?: TocEntry[];
}

function root(...children: MdastNode[]): MdastRoot {
  return { type: 'root', children };
}

function html(value: string, data?: Record<string, unknown>): MdastNode {
  return data ? { type: 'html', value, data } : { type: 'html', value };
}

// ---------------------------------------------------------------------------
// P-1 KaTeX (generated with the plugin's options)
// ---------------------------------------------------------------------------

/** `@crowi/plugin-renderer-katex` `renderMathToHtml`: the options and wrappers it uses. */
export function katexHtml(tex: string, display: boolean): string {
  const inner = KATEX_CAPTURE[`${display ? 'display' : 'inline'}:${tex}`];
  if (inner === undefined) throw new Error(`no captured KaTeX output for ${display ? 'display' : 'inline'} ${tex}; add it to katex-capture.ts`);
  return display ? `<div class="katex-block">${inner}</div>` : `<span class="katex-inline">${inner}</span>`;
}

/** The stored mdast node the KaTeX plugin leaves behind (`html` + optional `crowiMath` sidecar). */
export function katexNode(tex: string, display: boolean, sidecar = true): MdastNode {
  return html(katexHtml(tex, display), sidecar ? { crowiMath: { tex, display } } : undefined);
}

/** P-1 formula corpus. */
export const KATEX_FORMULAS: ReadonlyArray<{ tex: string; display: boolean; label: string }> = [
  { label: 'fraction-root', tex: String.raw`\frac{a_1}{\sqrt{x^2+1}}`, display: false },
  { label: 'sum-limits', tex: String.raw`\sum_{i=0}^{n} i^2`, display: true },
  { label: 'matrix', tex: String.raw`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`, display: true },
  { label: 'accents', tex: String.raw`\hat{a} \tilde{b} \vec{c} \widehat{abc} \overline{xyz} \underline{u} \utilde{x}`, display: false },
  { label: 'stretchy-arrows', tex: String.raw`\xrightarrow[below]{above} \overrightarrow{AB} \overbrace{a+b}^{n} \underbrace{c}_{m}`, display: true },
  { label: 'colors-boxes', tex: String.raw`\color{red}{x} \textcolor{#00ff00}{y} \colorbox{yellow}{z} \fcolorbox{red}{blue}{w} \boxed{q}`, display: false },
  { label: 'pmb-cancel', tex: String.raw`\pmb{x} \cancel{y} \bcancel{z} \xcancel{w} \sout{v}`, display: false },
  { label: 'japanese-text', tex: String.raw`\text{日本語テキスト} + x`, display: false },
  { label: 'parse-error', tex: String.raw`\frac{`, display: false },
  { label: 'long-binary', tex: String.raw`a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t+u+v+w+x+y+z+a+b+c+d+e+f+g+h`, display: false },
  { label: 'laps', tex: String.raw`\rlap{x} \mathrlap{y} \llap{z} \mathllap{w} \clap{c}`, display: false },
  { label: 'wide-delimiters', tex: String.raw`\left( \frac{a}{b} + \frac{c}{d} + \frac{e}{f} + \frac{g}{h} + \frac{i}{j} \right)`, display: true },
  { label: 'sqrt-binom', tex: String.raw`\sqrt[3]{x} \binom{n}{k} \dfrac{1}{2}`, display: false },
  { label: 'array-rules', tex: String.raw`\begin{array}{c|c} a & b \\ \hline c & d \\ \hdashline e & f \end{array}`, display: true },
  { label: 'cd', tex: String.raw`\begin{CD} A @>a>> B \\ @VbVV @AAcA \\ C @= D \end{CD}`, display: true },
  { label: 'tag', tex: String.raw`x \tag{1}`, display: true },
  { label: 'sizes', tex: String.raw`\tiny a \small b \large c \Huge d`, display: false },
  { label: 'fonts', tex: String.raw`\mathbb{R} \mathcal{L} \mathfrak{g} \mathscr{F} \mathbf{v} \boldsymbol{\alpha} \text{\textit{i}}`, display: false },
  { label: 'scripts', tex: String.raw`ä é ж ա ქ 한 中 ि`, display: false },
];

// ---------------------------------------------------------------------------
// Captured producer output
// ---------------------------------------------------------------------------
const HEADINGS_CAPTURE = {
  source:
    '# Constructor\n\n## हिन्दी\n\n## が\n\n## a＿b\n\n## aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n\n## Duplicate\n\n## Duplicate\n\nbody text',
  ast: {
    type: 'root',
    children: [
      {
        type: 'heading',
        depth: 1,
        children: [
          {
            type: 'text',
            value: 'Constructor',
          },
        ],
        data: {
          hProperties: {
            id: 'constructor',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value: 'हिन्दी',
          },
        ],
        data: {
          hProperties: {
            id: 'हिन्दी',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value: 'が',
          },
        ],
        data: {
          hProperties: {
            id: 'が',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value: 'a＿b',
          },
        ],
        data: {
          hProperties: {
            id: 'a＿b',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value:
              'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        ],
        data: {
          hProperties: {
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value: 'Duplicate',
          },
        ],
        data: {
          hProperties: {
            id: 'duplicate',
          },
        },
      },
      {
        type: 'heading',
        depth: 2,
        children: [
          {
            type: 'text',
            value: 'Duplicate',
          },
        ],
        data: {
          hProperties: {
            id: 'duplicate-1',
          },
        },
      },
      {
        type: 'paragraph',
        children: [
          {
            type: 'text',
            value: 'body text',
          },
        ],
      },
    ],
  },
  toc: [
    {
      level: 1,
      text: 'Constructor',
      anchorId: 'constructor',
    },
    {
      level: 2,
      text: 'हिन्दी',
      anchorId: 'हिन्दी',
    },
    {
      level: 2,
      text: 'が',
      anchorId: 'が',
    },
    {
      level: 2,
      text: 'a＿b',
      anchorId: 'a＿b',
    },
    {
      level: 2,
      text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      anchorId:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    {
      level: 2,
      text: 'Duplicate',
      anchorId: 'duplicate',
    },
    {
      level: 2,
      text: 'Duplicate',
      anchorId: 'duplicate-1',
    },
  ],
} as const;

const CORE_CAPTURE = {
  source:
    '---\ntitle: Example\ntags: a, b\n---\n\n> [!NOTE]\n> Alert body\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n- [ ] todo\n- [x] done\n\nemoji :smile: here\n\n![left](/img/left.png){width=40% align=left}\n\n![float](/img/float.png){width=120px float=right}\n\n![both](/img/both.png){width=50% align=center float=left}\n\n![plain](/img/plain.png)',
  ast: {
    type: 'root',
    children: [
      {
        type: 'crowiFrontmatter',
        entries: [
          {
            key: 'title',
            value: 'Example',
          },
          {
            key: 'tags',
            value: 'a, b',
          },
        ],
      },
      {
        type: 'crowiAlert',
        variant: 'note',
        children: [
          {
            type: 'paragraph',
            children: [
              {
                type: 'text',
                value: '[!NOTE]',
              },
              {
                type: 'break',
              },
              {
                type: 'text',
                value: 'Alert body',
              },
            ],
          },
        ],
        data: {
          hName: 'blockquote',
        },
      },
      {
        type: 'table',
        align: [null, null],
        children: [
          {
            type: 'tableRow',
            children: [
              {
                type: 'tableCell',
                children: [
                  {
                    type: 'text',
                    value: 'a',
                  },
                ],
              },
              {
                type: 'tableCell',
                children: [
                  {
                    type: 'text',
                    value: 'b',
                  },
                ],
              },
            ],
          },
          {
            type: 'tableRow',
            children: [
              {
                type: 'tableCell',
                children: [
                  {
                    type: 'text',
                    value: '1',
                  },
                ],
              },
              {
                type: 'tableCell',
                children: [
                  {
                    type: 'text',
                    value: '2',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'list',
        ordered: false,
        start: null,
        spread: false,
        children: [
          {
            type: 'listItem',
            spread: false,
            checked: false,
            children: [
              {
                type: 'paragraph',
                children: [
                  {
                    type: 'text',
                    value: 'todo',
                  },
                ],
              },
            ],
          },
          {
            type: 'listItem',
            spread: false,
            checked: true,
            children: [
              {
                type: 'paragraph',
                children: [
                  {
                    type: 'text',
                    value: 'done',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'paragraph',
        children: [
          {
            type: 'text',
            value: 'emoji ',
          },
          {
            type: 'text',
            value: '😄',
            data: {
              hName: 'span',
              hProperties: {
                role: 'img',
                ariaLabel: 'smile emoji',
              },
              hChildren: [
                {
                  type: 'text',
                  value: '😄',
                },
              ],
            },
          },
          {
            type: 'text',
            value: ' here',
          },
        ],
      },
      {
        type: 'crowiFigure',
        children: [
          {
            type: 'image',
            title: null,
            url: '/img/left.png',
            alt: 'left',
            data: {
              hProperties: {
                'data-crowi-image-width': '40%',
              },
            },
          },
        ],
        data: {
          hName: 'figure',
          hProperties: {
            className: 'crowi-figure',
            'data-crowi-image-align': 'left',
          },
        },
      },
      {
        type: 'crowiFigure',
        children: [
          {
            type: 'image',
            title: null,
            url: '/img/float.png',
            alt: 'float',
            data: {
              hProperties: {
                'data-crowi-image-width': '120px',
              },
            },
          },
        ],
        data: {
          hName: 'figure',
          hProperties: {
            className: 'crowi-figure',
            'data-crowi-image-float': 'right',
          },
        },
      },
      {
        type: 'crowiFigure',
        children: [
          {
            type: 'image',
            title: null,
            url: '/img/both.png',
            alt: 'both',
            data: {
              hProperties: {
                'data-crowi-image-width': '50%',
              },
            },
          },
        ],
        data: {
          hName: 'figure',
          hProperties: {
            className: 'crowi-figure',
            'data-crowi-image-align': 'center',
            'data-crowi-image-float': 'left',
          },
        },
      },
      {
        type: 'paragraph',
        children: [
          {
            type: 'image',
            title: null,
            url: '/img/plain.png',
            alt: 'plain',
          },
        ],
      },
    ],
  },
  toc: [],
} as const;

const MENTIONS_CAPTURE = {
  source: 'hello @alice and [[missing]] and [[/exists]]',
  ast: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'text',
            value: 'hello ',
          },
          {
            type: 'link',
            url: '/user/alice',
            title: null,
            children: [
              {
                type: 'text',
                value: '@alice',
              },
            ],
            data: {
              hProperties: {
                className: 'mention',
              },
            },
          },
          {
            type: 'text',
            value: ' and ',
          },
          {
            type: 'link',
            url: '#',
            title: null,
            children: [
              {
                type: 'text',
                value: 'missing',
              },
            ],
            data: {
              hProperties: {
                className: 'wikilink-broken',
              },
            },
          },
          {
            type: 'text',
            value: ' and ',
          },
          {
            type: 'link',
            url: '/exists',
            title: null,
            children: [
              {
                type: 'text',
                value: '/exists',
              },
            ],
            data: {},
          },
        ],
      },
    ],
  },
  toc: [],
} as const;

const SHIKI_CAPTURE = {
  source: '```ts\nconst answer = 42;\n\nfunction f() {\n  return answer;\n}\n```',
  ast: {
    type: 'root',
    children: [
      {
        type: 'html',
        value:
          '<pre class="shiki shiki-themes github-light github-dark" style="--shiki-light:#24292e;--shiki-dark:#e1e4e8;--shiki-light-bg:#fff;--shiki-dark-bg:#24292e" tabindex="0"><code><span class="line"><span style="--shiki-light:#D73A49;--shiki-dark:#F97583">const</span><span style="--shiki-light:#005CC5;--shiki-dark:#79B8FF"> answer</span><span style="--shiki-light:#D73A49;--shiki-dark:#F97583"> =</span><span style="--shiki-light:#005CC5;--shiki-dark:#79B8FF"> 42</span><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8">;</span></span>\n<span class="line"></span>\n<span class="line"><span style="--shiki-light:#D73A49;--shiki-dark:#F97583">function</span><span style="--shiki-light:#6F42C1;--shiki-dark:#B392F0"> f</span><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8">() {</span></span>\n<span class="line"><span style="--shiki-light:#D73A49;--shiki-dark:#F97583">  return</span><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8"> answer;</span></span>\n<span class="line"><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8">}</span></span></code></pre>',
        data: {
          crowiCode: {
            lang: 'ts',
            value: 'const answer = 42;\n\nfunction f() {\n  return answer;\n}',
            tokens: [
              [
                {
                  content: 'const',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: 'answer',
                  light: {
                    color: '#005CC5',
                  },
                  dark: {
                    color: '#79B8FF',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: '=',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: '42',
                  light: {
                    color: '#005CC5',
                  },
                  dark: {
                    color: '#79B8FF',
                  },
                },
                {
                  content: ';',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
              ],
              [],
              [
                {
                  content: 'function',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: 'f',
                  light: {
                    color: '#6F42C1',
                  },
                  dark: {
                    color: '#B392F0',
                  },
                },
                {
                  content: '() {',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
              ],
              [
                {
                  content: '  ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: 'return',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' answer;',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
              ],
              [
                {
                  content: '}',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
              ],
            ],
          },
        },
      },
    ],
  },
  toc: [],
} as const;

const SHIKI_ONE_LINE_CAPTURE = {
  source: '```ts\nconst answer = 42;\n```',
  ast: {
    type: 'root',
    children: [
      {
        type: 'html',
        value:
          '<pre class="shiki shiki-themes github-light github-dark" style="--shiki-light:#24292e;--shiki-dark:#e1e4e8;--shiki-light-bg:#fff;--shiki-dark-bg:#24292e" tabindex="0"><code><span class="line"><span style="--shiki-light:#D73A49;--shiki-dark:#F97583">const</span><span style="--shiki-light:#005CC5;--shiki-dark:#79B8FF"> answer</span><span style="--shiki-light:#D73A49;--shiki-dark:#F97583"> =</span><span style="--shiki-light:#005CC5;--shiki-dark:#79B8FF"> 42</span><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8">;</span></span></code></pre>',
        data: {
          crowiCode: {
            lang: 'ts',
            value: 'const answer = 42;',
            tokens: [
              [
                {
                  content: 'const',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: 'answer',
                  light: {
                    color: '#005CC5',
                  },
                  dark: {
                    color: '#79B8FF',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: '=',
                  light: {
                    color: '#D73A49',
                  },
                  dark: {
                    color: '#F97583',
                  },
                },
                {
                  content: ' ',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
                {
                  content: '42',
                  light: {
                    color: '#005CC5',
                  },
                  dark: {
                    color: '#79B8FF',
                  },
                },
                {
                  content: ';',
                  light: {
                    color: '#24292E',
                  },
                  dark: {
                    color: '#E1E4E8',
                  },
                },
              ],
            ],
          },
        },
      },
    ],
  },
  toc: [],
} as const;

const FOOTNOTES_CAPTURE = {
  source: 'one[^1] two[^1] three[^note]\n\n[^1]: the note\n[^note]: second',
  ast: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'text',
            value: 'one',
          },
          {
            type: 'footnoteReference',
            identifier: '1',
            label: '1',
          },
          {
            type: 'text',
            value: ' two',
          },
          {
            type: 'footnoteReference',
            identifier: '1',
            label: '1',
          },
          {
            type: 'text',
            value: ' three',
          },
          {
            type: 'footnoteReference',
            identifier: 'note',
            label: 'note',
          },
        ],
      },
      {
        type: 'footnoteDefinition',
        identifier: '1',
        label: '1',
        children: [
          {
            type: 'paragraph',
            children: [
              {
                type: 'text',
                value: 'the note',
              },
            ],
          },
        ],
      },
      {
        type: 'footnoteDefinition',
        identifier: 'note',
        label: 'note',
        children: [
          {
            type: 'paragraph',
            children: [
              {
                type: 'text',
                value: 'second',
              },
            ],
          },
        ],
      },
    ],
  },
  toc: [],
} as const;

const LINK_CARD_FULL_HTML =
  '<figure class="crowi-link-card"><a class="crowi-link-card-link" href="https://example.com/article" target="_blank" rel="noopener noreferrer"><div class="crowi-link-card-body"><div class="crowi-link-card-title">Example &lt;Title&gt;</div><div class="crowi-link-card-description">Desc &amp; more</div><div class="crowi-link-card-meta"><span class="crowi-link-card-site-name">Example Site</span><span class="crowi-link-card-domain">example.com</span></div></div><img class="crowi-link-card-image" alt="" loading="lazy" src="https://example.com/og.png"></a></figure>';
const LINK_CARD_FALLBACK_HTML =
  '<figure class="crowi-link-card"><a class="crowi-link-card-link" href="https://example.com/bare" target="_blank" rel="noopener noreferrer"><div class="crowi-link-card-body"><div class="crowi-link-card-title">example.com</div><div class="crowi-link-card-meta"><span class="crowi-link-card-domain">example.com</span></div></div></a></figure>';
const PLANTUML_SVG_SOURCE =
  '@startuml\nskinparam shadowing true\nAlice -> Bob : hello [[https://safe.example/x link]]\nnote right of Bob #red/blue : gradient\n@enduml';
const PLANTUML_SVG_HTML =
  '<div class="diagram-embed plantuml-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready"><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" data-diagram-type="SEQUENCE" width="217px" height="174px" viewBox="0 0 217 174" zoomAndPan="magnify" preserveAspectRatio="none" contentStyleType="text/css"><defs><filter id="f22seilmgbrd4" x="-1" y="-1" width="300%" height="300%"><feGaussianBlur result="blurOut" stdDeviation="2"/><feColorMatrix type="matrix" in="blurOut" result="blurOut2" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 .4 0"/><feOffset result="blurOut3" in="blurOut2" dx="4" dy="4"/><feBlend in="SourceGraphic" in2="blurOut3" mode="normal"/></filter><linearGradient x1="0%" y1="0%" x2="100%" y2="100%" id="g22seilmgbrd40"><stop stop-color="#F00" offset="0%"/><stop stop-color="#00F" offset="100%"/></linearGradient></defs><g font-family="sans-serif" lengthAdjust="spacing"><g><title>Alice</title><rect x="31.833" y="44.297" width="8" height="85.266" fill="#000" fill-opacity="0"/><line x1="35.333" y1="44.297" x2="35.333" y2="129.563"/></g><g><title>Bob</title><rect x="114.372" y="44.297" width="8" height="85.266" fill="#000" fill-opacity="0"/><line x1="117.872" y1="44.297" x2="117.872" y2="129.563"/></g><rect x="10" y="10" width="47.667" height="30.297" fill="#E2E2F0" filter="url(#f22seilmgbrd4)" rx="2.5" ry="2.5"/><text x="17" y="29.995" fill="#000" font-size="14" textLength="33.667">Alice</text><rect x="95.843" y="10" width="41.057" height="30.297" fill="#E2E2F0" filter="url(#f22seilmgbrd4)" rx="2.5" ry="2.5"/><text x="102.843" y="29.995" fill="#000" font-size="14" textLength="27.057">Bob</text><rect x="10" y="129.563" width="47.667" height="30.297" fill="#E2E2F0" filter="url(#f22seilmgbrd4)" rx="2.5" ry="2.5"/><text x="17" y="149.558" fill="#000" font-size="14" textLength="33.667">Alice</text><rect x="95.843" y="129.563" width="41.057" height="30.297" fill="#E2E2F0" filter="url(#f22seilmgbrd4)" rx="2.5" ry="2.5"/><text x="102.843" y="149.558" fill="#000" font-size="14" textLength="27.057">Bob</text><polygon points="105.872,69.43,115.872,73.43,105.872,77.43,109.872,73.43" fill="#181818"/><line x1="35.333" y1="73.43" x2="111.872" y2="73.43"/><text x="42.333" y="68.364" fill="#000" font-size="13" textLength="31.415">hello</text><a target="_top" href="https://safe.example/x" xlink:href="https://safe.example/x" xlink:type="simple" xlink:actuate="onRequest" xlink:show="new" title="https://safe.example/x" xlink:title="https://safe.example/x"><text x="77.88" y="68.364" fill="#00F" font-size="13" textLength="22.991" text-decoration="underline">link</text></a><path d="M122.872,86.43 L122.872,111.43 L197.872,111.43 L197.872,96.43 L187.872,86.43 L122.872,86.43" fill="url(#g22seilmgbrd40)" filter="url(#f22seilmgbrd4)"/><path d="M187.872,86.43 L187.872,96.43 L197.872,96.43 L187.872,86.43" fill="url(#g22seilmgbrd40)"/><text x="128.872" y="103.497" fill="#000" font-size="13" textLength="54.761">gradient</text></g></svg></div>';
const PLANTUML_PNG_SOURCE = '@startuml\nA -> B\n@enduml';
const PLANTUML_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAE0AAAByCAMAAAAh+6z6AAAAq1BMVEUAAAAHBwgMDAwRERIWFhgYGBghISMtLS0uLjEwMDM0NDg4ODs/P0NDQ0hOTlNQUFVUVFlaWl9aWmBjY2lpaW9ubnVwcHd5eX99fYSDg4eGhomJiYqNjZaPj5iQkJCTk5yampqYmKKkpKSioqqpqampqbStrbi0tL+1tcC9vb26usbFxcXCws7GxtLJycnKytfMzNnV1eLZ2efb2+jh4e/i4vDv7+/x8fH///8ycJkmAAAAKnRFWHRjb3B5bGVmdABHZW5lcmF0ZWQgYnkgaHR0cHM6Ly9wbGFudHVtbC5jb212zsofAAAANGlUWHRwbGFudHVtbAABAAAAeJxzKC5JLCopzc3hclTQtVNw4nJIzUsBcbkM9YwMjMz0LAC4RAlnwffGJgAAAnhJREFUeNrtmd9P2zAQx89OmrZLs1RZxwCNMTZAEy88Tdr//7qH7mESD9sQUqtC0ihtFbWBNnGWgmg89RwnrEMD+V5ysr7+1L74x+VKvsAGjW4SpmiK9qg0PXdZnyEC7S1Z+ZMRhnBeYrT+Gx3Rxv29e9dP9zBa4HeQmTIMBnq6cmcOOj1nWiFuqVRBEW8TpmgPM3RVpKHRKOp0PQdSM2hJ2uiXcVpE6401SLR3nXK0oTmd2EU48wTY+YWzNjosbnG43RrKQkQ76Q2Uobla+9UkkdAWXq1eaqaBTTu94XYBavo163lIy9Cm1x+A2kERrXmYje3HSaMEzYWLLHbzqFkQtAY0Wl13X05j43ZryXTfSyIH64frOi1I9o3sMR+lRMyJIPYSpwTNN5cw2PJGjpAWfQdaP7BL0D7dPZqfxVM8EsZTFpxKpmjPm4bew1xjbYEiFjWM5qA5C7cjdgYYbjHITxvCfS/40bqWmfzpP0DOUH2H87n2vF9o4XHZlSjwtzAGmeGKp7JC/hWtLe2HK3CaBTLDFU8vbpgxj0k1OC3ElM1vZ7NCxfJTBWv1sHyr3rry3dQkYkWluFnHhF12uQH+FQ2so2xgs7PuQBRBNLcEzyuCssurj1Vox4LlO/m5nI3+eovSCjQxTE+s3RdCBU4TwoxsWAWKCrTw3L4d1kZoLDqVLoAKe+GPOYYVaOpeeBhN3Qv/Ay2U9nuMvcBlg2k/vU9L2epHCOEqZmGwcnMFOPn75c6Qnrxihl5wwY2qmClaSVMVM1UxuzNVMVMVM0V7zrR8R1S5p0GLMUGc08wARQT58YDnSNzIBDkSZ1yORNT/9YqmaLf2G2f+8sjeoWvAAAAAAElFTkSuQmCC';
const MERMAID_SOURCE = 'graph TD\n  A[Start] --> B{Is it?}\n  B -->|Yes| C[OK]\n  B -->|No| D[End]';
const MERMAID_ALT = 'Mermaid diagram (flowchart)';
const MERMAID_SVG_BASE64 =
  'PHN2ZyBpZD0iY3Jvd2ktbWVybWFpZC0xIiB3aWR0aD0iMTAwJSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIiBjbGFzcz0iZmxvd2NoYXJ0IiB2aWV3Qm94PSItMTcgLTE4LjQgMjUxIDM4OS45OTk5OTk5OTk5OTk5IiByb2xlPSJncmFwaGljcy1kb2N1bWVudCBkb2N1bWVudCIgYXJpYS1yb2xlZGVzY3JpcHRpb249ImZsb3djaGFydC12MiI+PHN0eWxlPiNjcm93aS1tZXJtYWlkLTF7Zm9udC1mYW1pbHk6InRyZWJ1Y2hldCBtcyIsdmVyZGFuYSxhcmlhbCxzYW5zLXNlcmlmO2ZvbnQtc2l6ZToxNnB4O2ZpbGw6IzMzMzt9QGtleWZyYW1lcyBlZGdlLWFuaW1hdGlvbi1mcmFtZXtmcm9te3N0cm9rZS1kYXNob2Zmc2V0OjA7fX1Aa2V5ZnJhbWVzIGRhc2h7dG97c3Ryb2tlLWRhc2hvZmZzZXQ6MDt9fSNjcm93aS1tZXJtYWlkLTEgLmVkZ2UtYW5pbWF0aW9uLXNsb3d7c3Ryb2tlLWRhc2hhcnJheTo5LDUhaW1wb3J0YW50O3N0cm9rZS1kYXNob2Zmc2V0OjkwMDthbmltYXRpb246ZGFzaCA1MHMgbGluZWFyIGluZmluaXRlO3N0cm9rZS1saW5lY2FwOnJvdW5kO30jY3Jvd2ktbWVybWFpZC0xIC5lZGdlLWFuaW1hdGlvbi1mYXN0e3N0cm9rZS1kYXNoYXJyYXk6OSw1IWltcG9ydGFudDtzdHJva2UtZGFzaG9mZnNldDo5MDA7YW5pbWF0aW9uOmRhc2ggMjBzIGxpbmVhciBpbmZpbml0ZTtzdHJva2UtbGluZWNhcDpyb3VuZDt9I2Nyb3dpLW1lcm1haWQtMSAuZXJyb3ItaWNvbntmaWxsOmhzbCgyMjAuNTg4MjM1Mjk0MSwgMTAwJSwgOTguMzMzMzMzMzMzMyUpO30jY3Jvd2ktbWVybWFpZC0xIC5lcnJvci10ZXh0e2ZpbGw6cmdiKDguNTAwMDAwMDAwMiwgNS43NTAwMDAwMDAxLCAwKTtzdHJva2U6cmdiKDguNTAwMDAwMDAwMiwgNS43NTAwMDAwMDAxLCAwKTt9I2Nyb3dpLW1lcm1haWQtMSAuZWRnZS10aGlja25lc3Mtbm9ybWFse3N0cm9rZS13aWR0aDoxcHg7fSNjcm93aS1tZXJtYWlkLTEgLmVkZ2UtdGhpY2tuZXNzLXRoaWNre3N0cm9rZS13aWR0aDozLjVweDt9I2Nyb3dpLW1lcm1haWQtMSAuZWRnZS1wYXR0ZXJuLXNvbGlke3N0cm9rZS1kYXNoYXJyYXk6MDt9I2Nyb3dpLW1lcm1haWQtMSAuZWRnZS10aGlja25lc3MtaW52aXNpYmxle3N0cm9rZS13aWR0aDowO2ZpbGw6bm9uZTt9I2Nyb3dpLW1lcm1haWQtMSAuZWRnZS1wYXR0ZXJuLWRhc2hlZHtzdHJva2UtZGFzaGFycmF5OjM7fSNjcm93aS1tZXJtYWlkLTEgLmVkZ2UtcGF0dGVybi1kb3R0ZWR7c3Ryb2tlLWRhc2hhcnJheToyO30jY3Jvd2ktbWVybWFpZC0xIC5tYXJrZXJ7ZmlsbDojMGIwYjBiO3N0cm9rZTojMGIwYjBiO30jY3Jvd2ktbWVybWFpZC0xIC5tYXJrZXIuY3Jvc3N7c3Ryb2tlOiMwYjBiMGI7fSNjcm93aS1tZXJtYWlkLTEgc3Zne2ZvbnQtZmFtaWx5OiJ0cmVidWNoZXQgbXMiLHZlcmRhbmEsYXJpYWwsc2Fucy1zZXJpZjtmb250LXNpemU6MTZweDt9I2Nyb3dpLW1lcm1haWQtMSBwe21hcmdpbjowO30jY3Jvd2ktbWVybWFpZC0xIC5sYWJlbHtmb250LWZhbWlseToidHJlYnVjaGV0IG1zIix2ZXJkYW5hLGFyaWFsLHNhbnMtc2VyaWY7Y29sb3I6IzMzMzt9I2Nyb3dpLW1lcm1haWQtMSAuY2x1c3Rlci1sYWJlbCB0ZXh0e2ZpbGw6cmdiKDguNTAwMDAwMDAwMiwgNS43NTAwMDAwMDAxLCAwKTt9I2Nyb3dpLW1lcm1haWQtMSAuY2x1c3Rlci1sYWJlbCBzcGFue2NvbG9yOnJnYig4LjUwMDAwMDAwMDIsIDUuNzUwMDAwMDAwMSwgMCk7fSNjcm93aS1tZXJtYWlkLTEgLmNsdXN0ZXItbGFiZWwgc3BhbiBwe2JhY2tncm91bmQtY29sb3I6dHJhbnNwYXJlbnQ7fSNjcm93aS1tZXJtYWlkLTEgLmxhYmVsIHRleHQsI2Nyb3dpLW1lcm1haWQtMSBzcGFue2ZpbGw6IzMzMztjb2xvcjojMzMzO30jY3Jvd2ktbWVybWFpZC0xIC5ub2RlIHJlY3QsI2Nyb3dpLW1lcm1haWQtMSAubm9kZSBjaXJjbGUsI2Nyb3dpLW1lcm1haWQtMSAubm9kZSBlbGxpcHNlLCNjcm93aS1tZXJtYWlkLTEgLm5vZGUgcG9seWdvbiwjY3Jvd2ktbWVybWFpZC0xIC5ub2RlIHBhdGh7ZmlsbDojZmZmNGRkO3N0cm9rZTpoc2woNDAuNTg4MjM1Mjk0MSwgNjAlLCA4My4zMzMzMzMzMzMzJSk7c3Ryb2tlLXdpZHRoOjFweDt9I2Nyb3dpLW1lcm1haWQtMSAucm91Z2gtbm9kZSAubGFiZWwgdGV4dCwjY3Jvd2ktbWVybWFpZC0xIC5ub2RlIC5sYWJlbCB0ZXh0LCNjcm93aS1tZXJtYWlkLTEgLmltYWdlLXNoYXBlIC5sYWJlbCwjY3Jvd2ktbWVybWFpZC0xIC5pY29uLXNoYXBlIC5sYWJlbHt0ZXh0LWFuY2hvcjptaWRkbGU7fSNjcm93aS1tZXJtYWlkLTEgLm5vZGUgLmthdGV4IHBhdGh7ZmlsbDojMDAwO3N0cm9rZTojMDAwO3N0cm9rZS13aWR0aDoxcHg7fSNjcm93aS1tZXJtYWlkLTEgLnJvdWdoLW5vZGUgLmxhYmVsLCNjcm93aS1tZXJtYWlkLTEgLm5vZGUgLmxhYmVsLCNjcm93aS1tZXJtYWlkLTEgLmltYWdlLXNoYXBlIC5sYWJlbCwjY3Jvd2ktbWVybWFpZC0xIC5pY29uLXNoYXBlIC5sYWJlbHt0ZXh0LWFsaWduOmNlbnRlcjt9I2Nyb3dpLW1lcm1haWQtMSAubm9kZS5jbGlja2FibGV7Y3Vyc29yOnBvaW50ZXI7fSNjcm93aS1tZXJtYWlkLTEgLnJvb3QgLmFuY2hvciBwYXRoe2ZpbGw6IzBiMGIwYiFpbXBvcnRhbnQ7c3Ryb2tlLXdpZHRoOjA7c3Ryb2tlOiMwYjBiMGI7fSNjcm93aS1tZXJtYWlkLTEgLmFycm93aGVhZFBhdGh7ZmlsbDojMGIwYjBiO30jY3Jvd2ktbWVybWFpZC0xIC5lZGdlUGF0aCAucGF0aHtzdHJva2U6IzBiMGIwYjtzdHJva2Utd2lkdGg6MXB4O30jY3Jvd2ktbWVybWFpZC0xIC5mbG93Y2hhcnQtbGlua3tzdHJva2U6IzBiMGIwYjtmaWxsOm5vbmU7fSNjcm93aS1tZXJtYWlkLTEgLmVkZ2VMYWJlbHtiYWNrZ3JvdW5kLWNvbG9yOmhzbCgtNzkuNDExNzY0NzA1OSwgMTAwJSwgOTMuMzMzMzMzMzMzMyUpO3RleHQtYWxpZ246Y2VudGVyO30jY3Jvd2ktbWVybWFpZC0xIC5lZGdlTGFiZWwgcHtiYWNrZ3JvdW5kLWNvbG9yOmhzbCgtNzkuNDExNzY0NzA1OSwgMTAwJSwgOTMuMzMzMzMzMzMzMyUpO30jY3Jvd2ktbWVybWFpZC0xIC5lZGdlTGFiZWwgcmVjdHtvcGFjaXR5OjAuNTtiYWNrZ3JvdW5kLWNvbG9yOmhzbCgtNzkuNDExNzY0NzA1OSwgMTAwJSwgOTMuMzMzMzMzMzMzMyUpO2ZpbGw6aHNsKC03OS40MTE3NjQ3MDU5LCAxMDAlLCA5My4zMzMzMzMzMzMzJSk7fSNjcm93aS1tZXJtYWlkLTEgLmxhYmVsQmtne2JhY2tncm91bmQtY29sb3I6cmdiYSgyNDMuOTk5OTk5OTk5OSwgMjIwLjk5OTk5OTk5OTgsIDI1NSwgMC41KTt9I2Nyb3dpLW1lcm1haWQtMSAuY2x1c3RlciByZWN0e2ZpbGw6aHNsKDIyMC41ODgyMzUyOTQxLCAxMDAlLCA5OC4zMzMzMzMzMzMzJSk7c3Ryb2tlOmhzbCgyMjAuNTg4MjM1Mjk0MSwgNjAlLCA4OC4zMzMzMzMzMzMzJSk7c3Ryb2tlLXdpZHRoOjFweDt9I2Nyb3dpLW1lcm1haWQtMSAuY2x1c3RlciB0ZXh0e2ZpbGw6cmdiKDguNTAwMDAwMDAwMiwgNS43NTAwMDAwMDAxLCAwKTt9I2Nyb3dpLW1lcm1haWQtMSAuY2x1c3RlciBzcGFue2NvbG9yOnJnYig4LjUwMDAwMDAwMDIsIDUuNzUwMDAwMDAwMSwgMCk7fSNjcm93aS1tZXJtYWlkLTEgZGl2Lm1lcm1haWRUb29sdGlwe3Bvc2l0aW9uOmFic29sdXRlO3RleHQtYWxpZ246Y2VudGVyO21heC13aWR0aDoyMDBweDtwYWRkaW5nOjJweDtmb250LWZhbWlseToidHJlYnVjaGV0IG1zIix2ZXJkYW5hLGFyaWFsLHNhbnMtc2VyaWY7Zm9udC1zaXplOjEycHg7YmFja2dyb3VuZDpoc2woMjIwLjU4ODIzNTI5NDEsIDEwMCUsIDk4LjMzMzMzMzMzMzMlKTtib3JkZXI6MXB4IHNvbGlkIGhzbCgyMjAuNTg4MjM1Mjk0MSwgNjAlLCA4OC4zMzMzMzMzMzMzJSk7Ym9yZGVyLXJhZGl1czoycHg7cG9pbnRlci1ldmVudHM6bm9uZTt6LWluZGV4OjEwMDt9I2Nyb3dpLW1lcm1haWQtMSAuZmxvd2NoYXJ0VGl0bGVUZXh0e3RleHQtYW5jaG9yOm1pZGRsZTtmb250LXNpemU6MThweDtmaWxsOiMzMzM7fSNjcm93aS1tZXJtYWlkLTEgcmVjdC50ZXh0e2ZpbGw6bm9uZTtzdHJva2Utd2lkdGg6MDt9I2Nyb3dpLW1lcm1haWQtMSAuaWNvbi1zaGFwZSwjY3Jvd2ktbWVybWFpZC0xIC5pbWFnZS1zaGFwZXtiYWNrZ3JvdW5kLWNvbG9yOmhzbCgtNzkuNDExNzY0NzA1OSwgMTAwJSwgOTMuMzMzMzMzMzMzMyUpO3RleHQtYWxpZ246Y2VudGVyO30jY3Jvd2ktbWVybWFpZC0xIC5pY29uLXNoYXBlIHAsI2Nyb3dpLW1lcm1haWQtMSAuaW1hZ2Utc2hhcGUgcHtiYWNrZ3JvdW5kLWNvbG9yOmhzbCgtNzkuNDExNzY0NzA1OSwgMTAwJSwgOTMuMzMzMzMzMzMzMyUpO3BhZGRpbmc6MnB4O30jY3Jvd2ktbWVybWFpZC0xIC5pY29uLXNoYXBlIC5sYWJlbCByZWN0LCNjcm93aS1tZXJtYWlkLTEgLmltYWdlLXNoYXBlIC5sYWJlbCByZWN0e29wYWNpdHk6MC41O2JhY2tncm91bmQtY29sb3I6aHNsKC03OS40MTE3NjQ3MDU5LCAxMDAlLCA5My4zMzMzMzMzMzMzJSk7ZmlsbDpoc2woLTc5LjQxMTc2NDcwNTksIDEwMCUsIDkzLjMzMzMzMzMzMzMlKTt9I2Nyb3dpLW1lcm1haWQtMSAubGFiZWwtaWNvbntkaXNwbGF5OmlubGluZS1ibG9jaztoZWlnaHQ6MWVtO292ZXJmbG93OnZpc2libGU7dmVydGljYWwtYWxpZ246LTAuMTI1ZW07fSNjcm93aS1tZXJtYWlkLTEgLm5vZGUgLmxhYmVsLWljb24gcGF0aHtmaWxsOmN1cnJlbnRDb2xvcjtzdHJva2U6cmV2ZXJ0O3N0cm9rZS13aWR0aDpyZXZlcnQ7fSNjcm93aS1tZXJtYWlkLTEgLm5vZGUgLm5lby1ub2Rle3N0cm9rZTpoc2woNDAuNTg4MjM1Mjk0MSwgNjAlLCA4My4zMzMzMzMzMzMzJSk7fSNjcm93aS1tZXJtYWlkLTEgW2RhdGEtbG9vaz0ibmVvIl0ubm9kZSByZWN0LCNjcm93aS1tZXJtYWlkLTEgW2RhdGEtbG9vaz0ibmVvIl0uY2x1c3RlciByZWN0LCNjcm93aS1tZXJtYWlkLTEgW2RhdGEtbG9vaz0ibmVvIl0ubm9kZSBwb2x5Z29ue3N0cm9rZTp1cmwoI2Nyb3dpLW1lcm1haWQtMS1ncmFkaWVudCk7ZmlsdGVyOmRyb3Atc2hhZG93KCAxcHggMnB4IDJweCByZ2JhKDE4NSwxODUsMTg1LDEpKTt9I2Nyb3dpLW1lcm1haWQtMSBbZGF0YS1sb29rPSJuZW8iXS5zd2ltbGFuZS5jbHVzdGVyIHJlY3R7ZmlsdGVyOm5vbmU7fSNjcm93aS1tZXJtYWlkLTEgW2RhdGEtbG9vaz0ibmVvIl0ubm9kZSBwYXRoe3N0cm9rZTp1cmwoI2Nyb3dpLW1lcm1haWQtMS1ncmFkaWVudCk7c3Ryb2tlLXdpZHRoOjFweDt9I2Nyb3dpLW1lcm1haWQtMSBbZGF0YS1sb29rPSJuZW8iXS5ub2RlIC5vdXRlci1wYXRoe2ZpbHRlcjpkcm9wLXNoYWRvdyggMXB4IDJweCAycHggcmdiYSgxODUsMTg1LDE4NSwxKSk7fSNjcm93aS1tZXJtYWlkLTEgW2RhdGEtbG9vaz0ibmVvIl0ubm9kZSAubmVvLWxpbmUgcGF0aHtzdHJva2U6aHNsKDQwLjU4ODIzNTI5NDEsIDYwJSwgODMuMzMzMzMzMzMzMyUpO2ZpbHRlcjpub25lO30jY3Jvd2ktbWVybWFpZC0xIFtkYXRhLWxvb2s9Im5lbyJdLm5vZGUgY2lyY2xle3N0cm9rZTp1cmwoI2Nyb3dpLW1lcm1haWQtMS1ncmFkaWVudCk7ZmlsdGVyOmRyb3Atc2hhZG93KCAxcHggMnB4IDJweCByZ2JhKDE4NSwxODUsMTg1LDEpKTt9I2Nyb3dpLW1lcm1haWQtMSBbZGF0YS1sb29rPSJuZW8iXS5ub2RlIGNpcmNsZSAuc3RhdGUtc3RhcnR7ZmlsbDojMDAwMDAwO30jY3Jvd2ktbWVybWFpZC0xIFtkYXRhLWxvb2s9Im5lbyJdLmljb24tc2hhcGUgLmljb257ZmlsbDp1cmwoI2Nyb3dpLW1lcm1haWQtMS1ncmFkaWVudCk7ZmlsdGVyOmRyb3Atc2hhZG93KCAxcHggMnB4IDJweCByZ2JhKDE4NSwxODUsMTg1LDEpKTt9I2Nyb3dpLW1lcm1haWQtMSBbZGF0YS1sb29rPSJuZW8iXS5pY29uLXNoYXBlIC5pY29uLW5lbyBwYXRoe3N0cm9rZTp1cmwoI2Nyb3dpLW1lcm1haWQtMS1ncmFkaWVudCk7ZmlsdGVyOmRyb3Atc2hhZG93KCAxcHggMnB4IDJweCByZ2JhKDE4NSwxODUsMTg1LDEpKTt9I2Nyb3dpLW1lcm1haWQtMSA6cm9vdHstLW1lcm1haWQtZm9udC1mYW1pbHk6InRyZWJ1Y2hldCBtcyIsdmVyZGFuYSxhcmlhbCxzYW5zLXNlcmlmO308L3N0eWxlPjxnPjxtYXJrZXIgaWQ9ImNyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItcG9pbnRFbmQiIGNsYXNzPSJtYXJrZXIgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjUiIHJlZlk9IjUiIG1hcmtlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgbWFya2VyV2lkdGg9IjgiIG1hcmtlckhlaWdodD0iOCIgb3JpZW50PSJhdXRvIj48cGF0aCBkPSJNIDAgMCBMIDEwIDUgTCAwIDEwIHoiIGNsYXNzPSJhcnJvd01hcmtlclBhdGgiLz48L21hcmtlcj48bWFya2VyIGlkPSJjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLXBvaW50U3RhcnQiIGNsYXNzPSJtYXJrZXIgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjQuNSIgcmVmWT0iNSIgbWFya2VyVW5pdHM9InVzZXJTcGFjZU9uVXNlIiBtYXJrZXJXaWR0aD0iOCIgbWFya2VySGVpZ2h0PSI4IiBvcmllbnQ9ImF1dG8iPjxwYXRoIGQ9Ik0gMCA1IEwgMTAgMTAgTCAxMCAwIHoiIGNsYXNzPSJhcnJvd01hcmtlclBhdGgiLz48L21hcmtlcj48bWFya2VyIGlkPSJjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLXBvaW50RW5kLW1hcmdpbiIgY2xhc3M9Im1hcmtlciBmbG93Y2hhcnQtdjIiIHZpZXdCb3g9IjAgMCAxMS41IDE0IiByZWZYPSIxMS41IiByZWZZPSI3IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxMC41IiBtYXJrZXJIZWlnaHQ9IjE0IiBvcmllbnQ9ImF1dG8iPjxwYXRoIGQ9Ik0gMCAwIEwgMTEuNSA3IEwgMCAxNCB6IiBjbGFzcz0iYXJyb3dNYXJrZXJQYXRoIi8+PC9tYXJrZXI+PG1hcmtlciBpZD0iY3Jvd2ktbWVybWFpZC0xX2Zsb3djaGFydC12Mi1wb2ludFN0YXJ0LW1hcmdpbiIgY2xhc3M9Im1hcmtlciBmbG93Y2hhcnQtdjIiIHZpZXdCb3g9IjAgMCAxMS41IDE0IiByZWZYPSIxIiByZWZZPSI3IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxMS41IiBtYXJrZXJIZWlnaHQ9IjE0IiBvcmllbnQ9ImF1dG8iPjxwb2x5Z29uIHBvaW50cz0iMCw3IDExLjUsMTQgMTEuNSwwIiBjbGFzcz0iYXJyb3dNYXJrZXJQYXRoIi8+PC9tYXJrZXI+PG1hcmtlciBpZD0iY3Jvd2ktbWVybWFpZC0xX2Zsb3djaGFydC12Mi1jaXJjbGVFbmQiIGNsYXNzPSJtYXJrZXIgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjExIiByZWZZPSI1IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxMSIgbWFya2VySGVpZ2h0PSIxMSIgb3JpZW50PSJhdXRvIj48Y2lyY2xlIGN4PSI1IiBjeT0iNSIgcj0iNSIgY2xhc3M9ImFycm93TWFya2VyUGF0aCIvPjwvbWFya2VyPjxtYXJrZXIgaWQ9ImNyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItY2lyY2xlU3RhcnQiIGNsYXNzPSJtYXJrZXIgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9Ii0xIiByZWZZPSI1IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxMSIgbWFya2VySGVpZ2h0PSIxMSIgb3JpZW50PSJhdXRvIj48Y2lyY2xlIGN4PSI1IiBjeT0iNSIgcj0iNSIgY2xhc3M9ImFycm93TWFya2VyUGF0aCIvPjwvbWFya2VyPjxtYXJrZXIgaWQ9ImNyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItY2lyY2xlRW5kLW1hcmdpbiIgY2xhc3M9Im1hcmtlciBmbG93Y2hhcnQtdjIiIHZpZXdCb3g9IjAgMCAxMCAxMCIgcmVmWT0iNSIgcmVmWD0iMTIuMjUiIG1hcmtlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgbWFya2VyV2lkdGg9IjE0IiBtYXJrZXJIZWlnaHQ9IjE0IiBvcmllbnQ9ImF1dG8iPjxjaXJjbGUgY3g9IjUiIGN5PSI1IiByPSI1IiBjbGFzcz0iYXJyb3dNYXJrZXJQYXRoIi8+PC9tYXJrZXI+PG1hcmtlciBpZD0iY3Jvd2ktbWVybWFpZC0xX2Zsb3djaGFydC12Mi1jaXJjbGVTdGFydC1tYXJnaW4iIGNsYXNzPSJtYXJrZXIgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9Ii0yIiByZWZZPSI1IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxNCIgbWFya2VySGVpZ2h0PSIxNCIgb3JpZW50PSJhdXRvIj48Y2lyY2xlIGN4PSI1IiBjeT0iNSIgcj0iNSIgY2xhc3M9ImFycm93TWFya2VyUGF0aCIvPjwvbWFya2VyPjxtYXJrZXIgaWQ9ImNyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItY3Jvc3NFbmQiIGNsYXNzPSJtYXJrZXIgY3Jvc3MgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTEgMTEiIHJlZlg9IjEyIiByZWZZPSI1LjIiIG1hcmtlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgbWFya2VyV2lkdGg9IjExIiBtYXJrZXJIZWlnaHQ9IjExIiBvcmllbnQ9ImF1dG8iPjxwYXRoIGQ9Ik0gMSwxIGwgOSw5IE0gMTAsMSBsIC05LDkiIGNsYXNzPSJhcnJvd01hcmtlclBhdGgiLz48L21hcmtlcj48bWFya2VyIGlkPSJjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLWNyb3NzU3RhcnQiIGNsYXNzPSJtYXJrZXIgY3Jvc3MgZmxvd2NoYXJ0LXYyIiB2aWV3Qm94PSIwIDAgMTEgMTEiIHJlZlg9Ii0xIiByZWZZPSI1LjIiIG1hcmtlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgbWFya2VyV2lkdGg9IjExIiBtYXJrZXJIZWlnaHQ9IjExIiBvcmllbnQ9ImF1dG8iPjxwYXRoIGQ9Ik0gMSwxIGwgOSw5IE0gMTAsMSBsIC05LDkiIGNsYXNzPSJhcnJvd01hcmtlclBhdGgiLz48L21hcmtlcj48bWFya2VyIGlkPSJjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLWNyb3NzRW5kLW1hcmdpbiIgY2xhc3M9Im1hcmtlciBjcm9zcyBmbG93Y2hhcnQtdjIiIHZpZXdCb3g9IjAgMCAxNSAxNSIgcmVmWD0iMTcuNyIgcmVmWT0iNy41IiBtYXJrZXJVbml0cz0idXNlclNwYWNlT25Vc2UiIG1hcmtlcldpZHRoPSIxMiIgbWFya2VySGVpZ2h0PSIxMiIgb3JpZW50PSJhdXRvIj48cGF0aCBkPSJNIDEsMSBMIDE0LDE0IE0gMSwxNCBMIDE0LDEiIGNsYXNzPSJhcnJvd01hcmtlclBhdGgiLz48L21hcmtlcj48bWFya2VyIGlkPSJjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLWNyb3NzU3RhcnQtbWFyZ2luIiBjbGFzcz0ibWFya2VyIGNyb3NzIGZsb3djaGFydC12MiIgdmlld0JveD0iMCAwIDE1IDE1IiByZWZYPSItMy41IiByZWZZPSI3LjUiIG1hcmtlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSIgbWFya2VyV2lkdGg9IjEyIiBtYXJrZXJIZWlnaHQ9IjEyIiBvcmllbnQ9ImF1dG8iPjxwYXRoIGQ9Ik0gMSwxIEwgMTQsMTQgTSAxLDE0IEwgMTQsMSIgY2xhc3M9ImFycm93TWFya2VyUGF0aCIvPjwvbWFya2VyPjxnIGNsYXNzPSJyb290Ij48ZyBjbGFzcz0iY2x1c3RlcnMiLz48ZyBjbGFzcz0iZWRnZVBhdGhzIj48cGF0aCBkPSJNMTE0LjYsNTguOEwxMTQuNiw2NC43QzExNC42LDcwLjYsMTE0LjYsODIuNCwxMTQuNiw5My41MzNDMTE0LjYsMTA0LjY2NywxMTQuNiwxMTUuMTMzLDExNC42LDEyMC4zNjdMMTE0LjYsMTI1LjYiIGlkPSJjcm93aS1tZXJtYWlkLTEtTF9BX0JfMCIgY2xhc3M9ImVkZ2UtdGhpY2tuZXNzLW5vcm1hbCBlZGdlLXBhdHRlcm4tc29saWQgZWRnZS10aGlja25lc3Mtbm9ybWFsIGVkZ2UtcGF0dGVybi1zb2xpZCBmbG93Y2hhcnQtbGluayIgZGF0YS1lZGdlPSJ0cnVlIiBkYXRhLWV0PSJlZGdlIiBkYXRhLWlkPSJMX0FfQl8wIiBkYXRhLXBvaW50cz0iVzNzaWVDSTZNVEUwTGpZc0lua2lPalU0TGpoOUxIc2llQ0k2TVRFMExqWXNJbmtpT2prMExqSjlMSHNpZUNJNk1URTBMalU1T1RrNU9UazVPVGs1T1RrNExDSjVJam94TWprdU5qQXdNREF3TURBd01EQXdNREo5WFE9PSIgZGF0YS1sb29rPSJjbGFzc2ljIiBtYXJrZXItZW5kPSJ1cmwoI2Nyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItcG9pbnRFbmQpIi8+PHBhdGggZD0iTTkxLjcwMywyMTUuMTAzTDg0LjM1MywyMjUuMTUzQzc3LjAwMiwyMzUuMjAyLDYyLjMwMSwyNTUuMzAxLDU0Ljk1MSwyNzAuOTE3QzQ3LjYsMjg2LjUzMyw0Ny42LDI5Ny42NjcsNDcuNiwzMDMuMjMzTDQ3LjYsMzA4LjgiIGlkPSJjcm93aS1tZXJtYWlkLTEtTF9CX0NfMCIgY2xhc3M9ImVkZ2UtdGhpY2tuZXNzLW5vcm1hbCBlZGdlLXBhdHRlcm4tc29saWQgZWRnZS10aGlja25lc3Mtbm9ybWFsIGVkZ2UtcGF0dGVybi1zb2xpZCBmbG93Y2hhcnQtbGluayIgZGF0YS1lZGdlPSJ0cnVlIiBkYXRhLWV0PSJlZGdlIiBkYXRhLWlkPSJMX0JfQ18wIiBkYXRhLXBvaW50cz0iVzNzaWVDSTZPVEV1TnpBek5EQTBOemt4T1RJNU16a3NJbmtpT2pJeE5TNHhNRE0wTURRM09URTVNamswZlN4N0luZ2lPalEzTGpVNU9UazVPVGs1T1RrNU9UazVOQ3dpZVNJNk1qYzFMalI5TEhzaWVDSTZORGN1TlRrNU9UazVPVGs1T1RrNU9UazBMQ0o1SWpvek1USXVOems1T1RrNU9UazVPVGs1T1RWOVhRPT0iIGRhdGEtbG9vaz0iY2xhc3NpYyIgbWFya2VyLWVuZD0idXJsKCNjcm93aS1tZXJtYWlkLTFfZmxvd2NoYXJ0LXYyLXBvaW50RW5kKSIvPjxwYXRoIGQ9Ik0xMzcuNDk3LDIxNS4xMDNMMTQ0Ljg0NywyMjUuMTUzQzE1Mi4xOTgsMjM1LjIwMiwxNjYuODk5LDI1NS4zMDEsMTc0LjI0OSwyNzAuOTE3QzE4MS42LDI4Ni41MzMsMTgxLjYsMjk3LjY2NywxODEuNiwzMDMuMjMzTDE4MS42LDMwOC44IiBpZD0iY3Jvd2ktbWVybWFpZC0xLUxfQl9EXzAiIGNsYXNzPSJlZGdlLXRoaWNrbmVzcy1ub3JtYWwgZWRnZS1wYXR0ZXJuLXNvbGlkIGVkZ2UtdGhpY2tuZXNzLW5vcm1hbCBlZGdlLXBhdHRlcm4tc29saWQgZmxvd2NoYXJ0LWxpbmsiIGRhdGEtZWRnZT0idHJ1ZSIgZGF0YS1ldD0iZWRnZSIgZGF0YS1pZD0iTF9CX0RfMCIgZGF0YS1wb2ludHM9Ilczc2llQ0k2TVRNM0xqUTVOalU1TlRJd09EQTNNRFkyTENKNUlqb3lNVFV1TVRBek5EQTBOemt4T1RJNU16WjlMSHNpZUNJNk1UZ3hMallzSW5raU9qSTNOUzQwZlN4N0luZ2lPakU0TVM0MkxDSjVJam96TVRJdU56azVPVGs1T1RrNU9UazVPVFY5WFE9PSIgZGF0YS1sb29rPSJjbGFzc2ljIiBtYXJrZXItZW5kPSJ1cmwoI2Nyb3dpLW1lcm1haWQtMV9mbG93Y2hhcnQtdjItcG9pbnRFbmQpIi8+PC9nPjxnIGNsYXNzPSJlZGdlTGFiZWxzIj48ZyBjbGFzcz0iZWRnZUxhYmVsIj48ZyBjbGFzcz0ibGFiZWwiIGRhdGEtaWQ9IkxfQV9CXzAiIHRyYW5zZm9ybT0idHJhbnNsYXRlKC0wLjUsIDYuMjQpIj48dGV4dCB5PSItMTAuMSIgdGV4dC1hbmNob3I9Im1pZGRsZSI+PHRzcGFuIGNsYXNzPSJ0ZXh0LW91dGVyLXRzcGFuIHJvdyIgeD0iMCIgeT0iLTAuMWVtIiBkeT0iMS4xZW0iIHRleHQtYW5jaG9yPSJtaWRkbGUiLz48L3RleHQ+PC9nPjwvZz48Zz48cmVjdCBjbGFzcz0iYmFja2dyb3VuZCIvPjwvZz48ZyBjbGFzcz0iZWRnZUxhYmVsIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0Ny41OTk5OTk5OTk5OTk5OTQsIDI3NS40KSI+PGcgY2xhc3M9ImxhYmVsIiBkYXRhLWlkPSJMX0JfQ18wIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgtMTQuMzk5OTk5OTk5OTk5OTk5LCA2LjI0KSI+PGc+PHJlY3QgY2xhc3M9ImJhY2tncm91bmQiIHg9Ii0yIiB5PSItMTguNjQiIHdpZHRoPSIzMi44IiBoZWlnaHQ9IjI0LjgiLz48dGV4dCB5PSItMTAuMSIgdGV4dC1hbmNob3I9Im1pZGRsZSI+PHRzcGFuIGNsYXNzPSJ0ZXh0LW91dGVyLXRzcGFuIHJvdyIgeD0iMCIgeT0iLTAuMWVtIiBkeT0iMS4xZW0iIHRleHQtYW5jaG9yPSJtaWRkbGUiPjx0c3BhbiBmb250LXN0eWxlPSJub3JtYWwiIGNsYXNzPSJ0ZXh0LWlubmVyLXRzcGFuIiBmb250LXdlaWdodD0ibm9ybWFsIj5ZZXM8L3RzcGFuPjwvdHNwYW4+PC90ZXh0PjwvZz48L2c+PC9nPjxnIGNsYXNzPSJlZGdlTGFiZWwiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE4MS42LCAyNzUuNCkiPjxnIGNsYXNzPSJsYWJlbCIgZGF0YS1pZD0iTF9CX0RfMCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoLTkuNiwgNi4yNCkiPjxnPjxyZWN0IGNsYXNzPSJiYWNrZ3JvdW5kIiB4PSItMiIgeT0iLTE4LjY0IiB3aWR0aD0iMjMuMiIgaGVpZ2h0PSIyNC44Ii8+PHRleHQgeT0iLTEwLjEiIHRleHQtYW5jaG9yPSJtaWRkbGUiPjx0c3BhbiBjbGFzcz0idGV4dC1vdXRlci10c3BhbiByb3ciIHg9IjAiIHk9Ii0wLjFlbSIgZHk9IjEuMWVtIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIj48dHNwYW4gZm9udC1zdHlsZT0ibm9ybWFsIiBjbGFzcz0idGV4dC1pbm5lci10c3BhbiIgZm9udC13ZWlnaHQ9Im5vcm1hbCI+Tm88L3RzcGFuPjwvdHNwYW4+PC90ZXh0PjwvZz48L2c+PC9nPjwvZz48ZyBjbGFzcz0ibm9kZXMiPjxnIGNsYXNzPSJub2RlIGRlZmF1bHQiIGlkPSJjcm93aS1tZXJtYWlkLTEtZmxvd2NoYXJ0LUEtMCIgZGF0YS1sb29rPSJjbGFzc2ljIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMTQuNiwgMzMuNCkiPjxyZWN0IGNsYXNzPSJiYXNpYyBsYWJlbC1jb250YWluZXIiIHg9Ii01NCIgeT0iLTI1LjQiIHdpZHRoPSIxMDgiIGhlaWdodD0iNTAuOCIvPjxnIGNsYXNzPSJsYWJlbCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMCwgLTEwLjQpIj48cmVjdC8+PGc+PHJlY3QgY2xhc3M9ImJhY2tncm91bmQiLz48dGV4dCB5PSItMTAuMSI+PHRzcGFuIGNsYXNzPSJ0ZXh0LW91dGVyLXRzcGFuIHJvdyIgeD0iMCIgeT0iLTAuMWVtIiBkeT0iMS4xZW0iPjx0c3BhbiBmb250LXN0eWxlPSJub3JtYWwiIGNsYXNzPSJ0ZXh0LWlubmVyLXRzcGFuIiBmb250LXdlaWdodD0ibm9ybWFsIj5TdGFydDwvdHNwYW4+PC90c3Bhbj48L3RleHQ+PC9nPjwvZz48L2c+PGcgY2xhc3M9Im5vZGUgZGVmYXVsdCIgaWQ9ImNyb3dpLW1lcm1haWQtMS1mbG93Y2hhcnQtQi0xIiBkYXRhLWxvb2s9ImNsYXNzaWMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDExNC42LCAxODMuNzk5OTk5OTk5OTk5OTgpIj48cG9seWdvbiBwb2ludHM9IjU0LjE5OTk5OTk5OTk5OTk5NiwwIDEwOC4zOTk5OTk5OTk5OTk5OSwtNTQuMTk5OTk5OTk5OTk5OTk2IDU0LjE5OTk5OTk5OTk5OTk5NiwtMTA4LjM5OTk5OTk5OTk5OTk5IDAsLTU0LjE5OTk5OTk5OTk5OTk5NiIgY2xhc3M9ImxhYmVsLWNvbnRhaW5lciIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoLTUzLjY5OTk5OTk5OTk5OTk5NiwgNTQuMTk5OTk5OTk5OTk5OTk2KSIvPjxnIGNsYXNzPSJsYWJlbCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMCwgLTEwLjQpIj48cmVjdC8+PGc+PHJlY3QgY2xhc3M9ImJhY2tncm91bmQiLz48dGV4dCB5PSItMTAuMSI+PHRzcGFuIGNsYXNzPSJ0ZXh0LW91dGVyLXRzcGFuIHJvdyIgeD0iMCIgeT0iLTAuMWVtIiBkeT0iMS4xZW0iPjx0c3BhbiBmb250LXN0eWxlPSJub3JtYWwiIGNsYXNzPSJ0ZXh0LWlubmVyLXRzcGFuIiBmb250LXdlaWdodD0ibm9ybWFsIj5JczwvdHNwYW4+PHRzcGFuIGZvbnQtc3R5bGU9Im5vcm1hbCIgY2xhc3M9InRleHQtaW5uZXItdHNwYW4iIGZvbnQtd2VpZ2h0PSJub3JtYWwiPiBpdD88L3RzcGFuPjwvdHNwYW4+PC90ZXh0PjwvZz48L2c+PC9nPjxnIGNsYXNzPSJub2RlIGRlZmF1bHQiIGlkPSJjcm93aS1tZXJtYWlkLTEtZmxvd2NoYXJ0LUMtMyIgZGF0YS1sb29rPSJjbGFzc2ljIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg0Ny41OTk5OTk5OTk5OTk5OTQsIDMzOC4xOTk5OTk5OTk5OTk5MykiPjxyZWN0IGNsYXNzPSJiYXNpYyBsYWJlbC1jb250YWluZXIiIHg9Ii0zOS42IiB5PSItMjUuNCIgd2lkdGg9Ijc5LjIiIGhlaWdodD0iNTAuOCIvPjxnIGNsYXNzPSJsYWJlbCIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMCwgLTEwLjQpIj48cmVjdC8+PGc+PHJlY3QgY2xhc3M9ImJhY2tncm91bmQiLz48dGV4dCB5PSItMTAuMSI+PHRzcGFuIGNsYXNzPSJ0ZXh0LW91dGVyLXRzcGFuIHJvdyIgeD0iMCIgeT0iLTAuMWVtIiBkeT0iMS4xZW0iPjx0c3BhbiBmb250LXN0eWxlPSJub3JtYWwiIGNsYXNzPSJ0ZXh0LWlubmVyLXRzcGFuIiBmb250LXdlaWdodD0ibm9ybWFsIj5PSzwvdHNwYW4+PC90c3Bhbj48L3RleHQ+PC9nPjwvZz48L2c+PGcgY2xhc3M9Im5vZGUgZGVmYXVsdCIgaWQ9ImNyb3dpLW1lcm1haWQtMS1mbG93Y2hhcnQtRC01IiBkYXRhLWxvb2s9ImNsYXNzaWMiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE4MS42LCAzMzguMTk5OTk5OTk5OTk5OTMpIj48cmVjdCBjbGFzcz0iYmFzaWMgbGFiZWwtY29udGFpbmVyIiB4PSItNDQuNCIgeT0iLTI1LjQiIHdpZHRoPSI4OC44IiBoZWlnaHQ9IjUwLjgiLz48ZyBjbGFzcz0ibGFiZWwiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDAsIC0xMC40KSI+PHJlY3QvPjxnPjxyZWN0IGNsYXNzPSJiYWNrZ3JvdW5kIi8+PHRleHQgeT0iLTEwLjEiPjx0c3BhbiBjbGFzcz0idGV4dC1vdXRlci10c3BhbiByb3ciIHg9IjAiIHk9Ii0wLjFlbSIgZHk9IjEuMWVtIj48dHNwYW4gZm9udC1zdHlsZT0ibm9ybWFsIiBjbGFzcz0idGV4dC1pbm5lci10c3BhbiIgZm9udC13ZWlnaHQ9Im5vcm1hbCI+RW5kPC90c3Bhbj48L3RzcGFuPjwvdGV4dD48L2c+PC9nPjwvZz48L2c+PC9nPjwvZz48ZGVmcz48ZmlsdGVyIGlkPSJjcm93aS1tZXJtYWlkLTEtZHJvcC1zaGFkb3ciIGhlaWdodD0iMTMwJSIgd2lkdGg9IjEzMCUiLz48L2RlZnM+PGRlZnM+PGZpbHRlciBpZD0iY3Jvd2ktbWVybWFpZC0xLWRyb3Atc2hhZG93LXNtYWxsIiBoZWlnaHQ9IjE1MCUiIHdpZHRoPSIxNTAlIi8+PC9kZWZzPjxsaW5lYXJHcmFkaWVudCBpZD0iY3Jvd2ktbWVybWFpZC0xLWdyYWRpZW50IiBncmFkaWVudFVuaXRzPSJvYmplY3RCb3VuZGluZ0JveCIgeDE9IjAlIiB5MT0iMCUiIHgyPSIxMDAlIiB5Mj0iMCUiPjxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9ImhzbCg0MC41ODgyMzUyOTQxLCA2MCUsIDgzLjMzMzMzMzMzMzMlKSIgc3RvcC1vcGFjaXR5PSIxIi8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSJoc2woLTc5LjQxMTc2NDcwNTksIDYwJSwgODMuMzMzMzMzMzMzMyUpIiBzdG9wLW9wYWNpdHk9IjEiLz48L2xpbmVhckdyYWRpZW50Pjwvc3ZnPg==';
const MERMAID_HTML_PREFIX =
  '<img class="diagram-embed mermaid-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready" alt="Mermaid diagram (flowchart)" src="data:image/svg+xml;base64,';
const MERMAID_HTML_SUFFIX = '" width="251" height="390">';
const PLANTUML_SVG_SIDECAR = {
  kind: 'plantuml',
  alt: 'PlantUML diagram',
  image: {
    mediaType: 'image/svg+xml',
    base64:
      'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHhtbG5zOnhsaW5rPSJodHRwOi8vd3d3LnczLm9yZy8xOTk5L3hsaW5rIiB2ZXJzaW9uPSIxLjEiIGRhdGEtZGlhZ3JhbS10eXBlPSJTRVFVRU5DRSIgd2lkdGg9IjIxN3B4IiBoZWlnaHQ9IjE3NHB4IiB2aWV3Qm94PSIwIDAgMjE3IDE3NCIgem9vbUFuZFBhbj0ibWFnbmlmeSIgcHJlc2VydmVBc3BlY3RSYXRpbz0ibm9uZSIgY29udGVudFN0eWxlVHlwZT0idGV4dC9jc3MiPjxkZWZzPjxmaWx0ZXIgaWQ9ImYyMnNlaWxtZ2JyZDQiIHg9Ii0xIiB5PSItMSIgd2lkdGg9IjMwMCUiIGhlaWdodD0iMzAwJSI+PGZlR2F1c3NpYW5CbHVyIHJlc3VsdD0iYmx1ck91dCIgc3RkRGV2aWF0aW9uPSIyIi8+PGZlQ29sb3JNYXRyaXggdHlwZT0ibWF0cml4IiBpbj0iYmx1ck91dCIgcmVzdWx0PSJibHVyT3V0MiIgdmFsdWVzPSIwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAuNCAwIi8+PGZlT2Zmc2V0IHJlc3VsdD0iYmx1ck91dDMiIGluPSJibHVyT3V0MiIgZHg9IjQiIGR5PSI0Ii8+PGZlQmxlbmQgaW49IlNvdXJjZUdyYXBoaWMiIGluMj0iYmx1ck91dDMiIG1vZGU9Im5vcm1hbCIvPjwvZmlsdGVyPjxsaW5lYXJHcmFkaWVudCB4MT0iMCUiIHkxPSIwJSIgeDI9IjEwMCUiIHkyPSIxMDAlIiBpZD0iZzIyc2VpbG1nYnJkNDAiPjxzdG9wIHN0b3AtY29sb3I9IiNGMDAiIG9mZnNldD0iMCUiLz48c3RvcCBzdG9wLWNvbG9yPSIjMDBGIiBvZmZzZXQ9IjEwMCUiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48ZyBmb250LWZhbWlseT0ic2Fucy1zZXJpZiIgbGVuZ3RoQWRqdXN0PSJzcGFjaW5nIj48Zz48dGl0bGU+QWxpY2U8L3RpdGxlPjxyZWN0IHg9IjMxLjgzMyIgeT0iNDQuMjk3IiB3aWR0aD0iOCIgaGVpZ2h0PSI4NS4yNjYiIGZpbGw9IiMwMDAiIGZpbGwtb3BhY2l0eT0iMCIvPjxsaW5lIHgxPSIzNS4zMzMiIHkxPSI0NC4yOTciIHgyPSIzNS4zMzMiIHkyPSIxMjkuNTYzIi8+PC9nPjxnPjx0aXRsZT5Cb2I8L3RpdGxlPjxyZWN0IHg9IjExNC4zNzIiIHk9IjQ0LjI5NyIgd2lkdGg9IjgiIGhlaWdodD0iODUuMjY2IiBmaWxsPSIjMDAwIiBmaWxsLW9wYWNpdHk9IjAiLz48bGluZSB4MT0iMTE3Ljg3MiIgeTE9IjQ0LjI5NyIgeDI9IjExNy44NzIiIHkyPSIxMjkuNTYzIi8+PC9nPjxyZWN0IHg9IjEwIiB5PSIxMCIgd2lkdGg9IjQ3LjY2NyIgaGVpZ2h0PSIzMC4yOTciIGZpbGw9IiNFMkUyRjAiIGZpbHRlcj0idXJsKCNmMjJzZWlsbWdicmQ0KSIgcng9IjIuNSIgcnk9IjIuNSIvPjx0ZXh0IHg9IjE3IiB5PSIyOS45OTUiIGZpbGw9IiMwMDAiIGZvbnQtc2l6ZT0iMTQiIHRleHRMZW5ndGg9IjMzLjY2NyI+QWxpY2U8L3RleHQ+PHJlY3QgeD0iOTUuODQzIiB5PSIxMCIgd2lkdGg9IjQxLjA1NyIgaGVpZ2h0PSIzMC4yOTciIGZpbGw9IiNFMkUyRjAiIGZpbHRlcj0idXJsKCNmMjJzZWlsbWdicmQ0KSIgcng9IjIuNSIgcnk9IjIuNSIvPjx0ZXh0IHg9IjEwMi44NDMiIHk9IjI5Ljk5NSIgZmlsbD0iIzAwMCIgZm9udC1zaXplPSIxNCIgdGV4dExlbmd0aD0iMjcuMDU3Ij5Cb2I8L3RleHQ+PHJlY3QgeD0iMTAiIHk9IjEyOS41NjMiIHdpZHRoPSI0Ny42NjciIGhlaWdodD0iMzAuMjk3IiBmaWxsPSIjRTJFMkYwIiBmaWx0ZXI9InVybCgjZjIyc2VpbG1nYnJkNCkiIHJ4PSIyLjUiIHJ5PSIyLjUiLz48dGV4dCB4PSIxNyIgeT0iMTQ5LjU1OCIgZmlsbD0iIzAwMCIgZm9udC1zaXplPSIxNCIgdGV4dExlbmd0aD0iMzMuNjY3Ij5BbGljZTwvdGV4dD48cmVjdCB4PSI5NS44NDMiIHk9IjEyOS41NjMiIHdpZHRoPSI0MS4wNTciIGhlaWdodD0iMzAuMjk3IiBmaWxsPSIjRTJFMkYwIiBmaWx0ZXI9InVybCgjZjIyc2VpbG1nYnJkNCkiIHJ4PSIyLjUiIHJ5PSIyLjUiLz48dGV4dCB4PSIxMDIuODQzIiB5PSIxNDkuNTU4IiBmaWxsPSIjMDAwIiBmb250LXNpemU9IjE0IiB0ZXh0TGVuZ3RoPSIyNy4wNTciPkJvYjwvdGV4dD48cG9seWdvbiBwb2ludHM9IjEwNS44NzIsNjkuNDMsMTE1Ljg3Miw3My40MywxMDUuODcyLDc3LjQzLDEwOS44NzIsNzMuNDMiIGZpbGw9IiMxODE4MTgiLz48bGluZSB4MT0iMzUuMzMzIiB5MT0iNzMuNDMiIHgyPSIxMTEuODcyIiB5Mj0iNzMuNDMiLz48dGV4dCB4PSI0Mi4zMzMiIHk9IjY4LjM2NCIgZmlsbD0iIzAwMCIgZm9udC1zaXplPSIxMyIgdGV4dExlbmd0aD0iMzEuNDE1Ij5oZWxsbzwvdGV4dD48YSB0YXJnZXQ9Il90b3AiIHhsaW5rOnR5cGU9InNpbXBsZSIgeGxpbms6YWN0dWF0ZT0ib25SZXF1ZXN0IiB4bGluazpzaG93PSJuZXciIHRpdGxlPSJodHRwczovL3NhZmUuZXhhbXBsZS94IiB4bGluazp0aXRsZT0iaHR0cHM6Ly9zYWZlLmV4YW1wbGUveCI+PHRleHQgeD0iNzcuODgiIHk9IjY4LjM2NCIgZmlsbD0iIzAwRiIgZm9udC1zaXplPSIxMyIgdGV4dExlbmd0aD0iMjIuOTkxIiB0ZXh0LWRlY29yYXRpb249InVuZGVybGluZSI+bGluazwvdGV4dD48L2E+PHBhdGggZD0iTTEyMi44NzIsODYuNDMgTDEyMi44NzIsMTExLjQzIEwxOTcuODcyLDExMS40MyBMMTk3Ljg3Miw5Ni40MyBMMTg3Ljg3Miw4Ni40MyBMMTIyLjg3Miw4Ni40MyIgZmlsbD0idXJsKCNnMjJzZWlsbWdicmQ0MCkiIGZpbHRlcj0idXJsKCNmMjJzZWlsbWdicmQ0KSIvPjxwYXRoIGQ9Ik0xODcuODcyLDg2LjQzIEwxODcuODcyLDk2LjQzIEwxOTcuODcyLDk2LjQzIEwxODcuODcyLDg2LjQzIiBmaWxsPSJ1cmwoI2cyMnNlaWxtZ2JyZDQwKSIvPjx0ZXh0IHg9IjEyOC44NzIiIHk9IjEwMy40OTciIGZpbGw9IiMwMDAiIGZvbnQtc2l6ZT0iMTMiIHRleHRMZW5ndGg9IjU0Ljc2MSI+Z3JhZGllbnQ8L3RleHQ+PC9nPjwvc3ZnPg==',
    width: 217,
    height: 174,
  },
};

const MERMAID_HTML = `${MERMAID_HTML_PREFIX}${MERMAID_SVG_BASE64}${MERMAID_HTML_SUFFIX}`;

function withPlantUmlSidecar(sidecar: boolean): MdastNode {
  return html(PLANTUML_SVG_HTML, sidecar ? { crowiDiagram: PLANTUML_SVG_SIDECAR } : undefined);
}

function plantUmlPngNode(sidecar: boolean): MdastNode {
  const value = `<img class="diagram-embed plantuml-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready" alt="" src="data:image/png;base64,${PLANTUML_PNG_BASE64}">`;
  return html(
    value,
    sidecar
      ? { crowiDiagram: { kind: 'plantuml', alt: 'PlantUML diagram', image: { mediaType: 'image/png', base64: PLANTUML_PNG_BASE64, width: 77, height: 114 } } }
      : undefined,
  );
}

function mermaidNode(sidecar: boolean): MdastNode {
  return html(
    MERMAID_HTML,
    sidecar
      ? {
          crowiDiagram: {
            kind: 'mermaid',
            diagramType: 'flowchart',
            alt: MERMAID_ALT,
            image: { mediaType: 'image/svg+xml', base64: MERMAID_SVG_BASE64, width: 251, height: 390 },
          },
        }
      : undefined,
  );
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** `api/src/renderer/cache/reservation.ts` output, verbatim. */
export const PLACEHOLDER_HTML = {
  aspect: '<div class="crowi-embed-placeholder crowi-embed-placeholder-aspect" style="aspect-ratio:1.7778;" aria-hidden="true"></div>',
  fixed: '<div class="crowi-embed-placeholder crowi-embed-placeholder-fixed" style="width:320px;height:180px;" aria-hidden="true"></div>',
  card: '<div class="crowi-embed-placeholder crowi-embed-placeholder-card crowi-embed-placeholder-card-medium" style="height:120px;" aria-hidden="true"></div>',
  errorNotFound:
    '<div class="crowi-embed-placeholder crowi-embed-placeholder-error crowi-embed-placeholder-error-not_found" role="status"><div class="crowi-embed-placeholder crowi-embed-placeholder-aspect" style="aspect-ratio:1.7778;" aria-hidden="true"></div><span class="crowi-embed-placeholder-error-label">Embed source not found.</span></div>',
  sizeLimit:
    '<div class="crowi-embed-placeholder crowi-embed-placeholder-error crowi-embed-placeholder-error-size-limit" data-reason="entry-too-large" role="status"><span class="crowi-embed-placeholder-error-label">Embed exceeded the per-entry size limit</span></div>',
  mermaidError:
    '<div class="mermaid-embed mermaid-error" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="error" role="status"><span>Mermaid diagram could not be rendered</span></div>',
} as const;

export const producerHtmlFixtures = {
  'P-2 mermaid': {
    id: 'P-2',
    capturedFrom: '@crowi/plugin-renderer-mermaid createMermaidRenderer().render (dist)',
    source: MERMAID_SOURCE,
    sidecar: true,
    ast: root(mermaidNode(true)),
  },
  'P-2 mermaid (no sidecar)': {
    id: 'P-2',
    capturedFrom: '@crowi/plugin-renderer-mermaid createMermaidRenderer().render (dist), sidecar removed',
    source: MERMAID_SOURCE,
    sidecar: false,
    ast: root(mermaidNode(false)),
  },
  'P-3 plantuml svg': {
    id: 'P-3',
    capturedFrom: '@crowi/plugin-renderer-plantuml createPlantUmlRenderer({ outputFormat: svg }) against plantuml/plantuml-server:jetty',
    source: PLANTUML_SVG_SOURCE,
    sidecar: true,
    ast: root(withPlantUmlSidecar(true)),
  },
  'P-3 plantuml svg (no sidecar)': {
    id: 'P-3',
    capturedFrom: '@crowi/plugin-renderer-plantuml createPlantUmlRenderer({ outputFormat: svg }), sidecar removed',
    source: PLANTUML_SVG_SOURCE,
    sidecar: false,
    ast: root(withPlantUmlSidecar(false)),
  },
  'P-3 plantuml png': {
    id: 'P-3',
    capturedFrom: '@crowi/plugin-renderer-plantuml createPlantUmlRenderer({ outputFormat: png }) against plantuml/plantuml-server:jetty',
    source: PLANTUML_PNG_SOURCE,
    sidecar: true,
    ast: root(plantUmlPngNode(true)),
  },
  'P-3 plantuml png (no sidecar)': {
    id: 'P-3',
    capturedFrom: '@crowi/plugin-renderer-plantuml createPlantUmlRenderer({ outputFormat: png }), sidecar removed',
    source: PLANTUML_PNG_SOURCE,
    sidecar: false,
    ast: root(plantUmlPngNode(false)),
  },
  'P-4 link card': {
    id: 'P-4',
    capturedFrom: 'api renderer core/link-card renderCard + renderFallbackCard',
    source: '@[card](https://example.com/article)\n\n@[card](https://example.com/bare)',
    sidecar: false,
    ast: root(
      html(LINK_CARD_FULL_HTML),
      html(LINK_CARD_FALLBACK_HTML),
      {
        type: 'table',
        align: [null],
        children: [
          { type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'card' }] }] },
          { type: 'tableRow', children: [{ type: 'tableCell', children: [html(LINK_CARD_FULL_HTML)] }] },
        ],
      },
      { type: 'paragraph', children: [{ type: 'text', value: 'inline ' }, html(LINK_CARD_FALLBACK_HTML), { type: 'text', value: ' after' }] },
    ),
  },
  'P-5 mention / wikilink': {
    id: 'P-5',
    capturedFrom: 'renderer pipeline core transforms (mentions, wikilinks)',
    source: MENTIONS_CAPTURE.source,
    sidecar: false,
    ast: deepClone(MENTIONS_CAPTURE.ast) as unknown as MdastRoot,
  },
  'P-6 shiki': {
    id: 'P-6',
    capturedFrom: 'renderer pipeline core syntax-highlight (shiki github-light/github-dark, defaultColor:false)',
    source: SHIKI_CAPTURE.source,
    sidecar: true,
    ast: deepClone(SHIKI_CAPTURE.ast) as unknown as MdastRoot,
  },
  'P-6 legacy heading': {
    id: 'P-6',
    capturedFrom: 'crowi-legacy plugin `##heading` → heading node (stored shape)',
    source: '##heading',
    sidecar: false,
    ast: root({ type: 'heading', depth: 2, children: [{ type: 'text', value: 'heading' }], data: { hProperties: { id: 'heading' } } }),
    toc: [{ level: 2, text: 'heading', anchorId: 'heading' }],
  },
  'P-7 core': {
    id: 'P-7',
    capturedFrom: 'renderer pipeline core transforms (frontmatter, github-alerts, gfm, emoji, image-attrs)',
    source: CORE_CAPTURE.source,
    sidecar: false,
    ast: root(
      ...(deepClone(CORE_CAPTURE.ast).children as unknown as MdastNode[]),
      html(PLACEHOLDER_HTML.aspect),
      html(PLACEHOLDER_HTML.errorNotFound),
      html(PLACEHOLDER_HTML.sizeLimit),
      html(PLACEHOLDER_HTML.mermaidError),
    ),
  },
  'P-7 headings': {
    id: 'P-7',
    capturedFrom: 'renderer pipeline core headings (makeRemarkHeadings, github-slugger)',
    source: HEADINGS_CAPTURE.source,
    sidecar: false,
    ast: deepClone(HEADINGS_CAPTURE.ast) as unknown as MdastRoot,
    toc: deepClone(HEADINGS_CAPTURE.toc) as unknown as TocEntry[],
  },
  'P-8 footnotes (golden corpus)': {
    id: 'P-8',
    capturedFrom: 'packages/api/src/renderer/__fixtures__/golden-corpus/gfm-references.json case "footnote" expectedAst',
    source: 'body text[^1]\n\n[^1]: the note',
    sidecar: false,
    ast: root(
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'body text' },
          { type: 'footnoteReference', identifier: '1', label: '1' },
        ],
      },
      { type: 'footnoteDefinition', identifier: '1', label: '1', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'the note' }] }] },
    ),
  },
  'P-8 footnotes (multiple references)': {
    id: 'P-8',
    capturedFrom: 'renderer pipeline (remark-gfm footnotes)',
    source: FOOTNOTES_CAPTURE.source,
    sidecar: false,
    ast: deepClone(FOOTNOTES_CAPTURE.ast) as unknown as MdastRoot,
  },
} satisfies Record<string, ProducerHtmlFixture>;

export const SHIKI_ONE_LINE_HTML: string = (SHIKI_ONE_LINE_CAPTURE.ast.children[0] as { value: string }).value;

export function katexFixture(sidecar: boolean): ProducerHtmlFixture {
  return {
    id: 'P-1',
    capturedFrom: '@crowi/plugin-renderer-katex renderMathToHtml options, captured in katex-capture.ts',
    source: KATEX_FORMULAS.map((f) => (f.display ? `$$${f.tex}$$` : `$${f.tex}$`)).join('\n\n'),
    sidecar,
    ast: root(
      ...KATEX_FORMULAS.map((f) =>
        f.display
          ? katexNode(f.tex, true, sidecar)
          : { type: 'paragraph', children: [{ type: 'text', value: `${f.label}: ` }, katexNode(f.tex, false, sidecar)] },
      ),
    ),
  };
}

// ---------------------------------------------------------------------------
// T table: hostile input
// ---------------------------------------------------------------------------

export interface HostileFixture {
  id: string;
  label: string;
  /** Raw HTML stored as an `html` node. */
  html?: string;
  /** Or a whole stored AST (hName / hProperties / hChildren attacks). */
  ast?: MdastRoot;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export const hostilePageHtmlFixtures: HostileFixture[] = [
  // T-1 execution
  { id: 'T-1', label: 'script element', html: '<script>window.__crowiPwned = 1</script><p>after</p>' },
  { id: 'T-1', label: 'img onerror', html: '<img src="x" onerror="window.__crowiPwned=1">' },
  { id: 'T-1', label: 'mixed-case event', html: '<p OnClIcK="window.__crowiPwned=1" onmouseover="x()">p</p>' },
  { id: 'T-1', label: 'body onload', html: '<body onload="window.__crowiPwned=1"><p>b</p></body>' },
  { id: 'T-1', label: 'custom element / is', html: '<x-evil onclick="1">c</x-evil><p is="x-evil">is</p>' },
  {
    id: 'T-1',
    label: 'svg foreignObject / SMIL / use',
    html: `<svg xmlns="${SVG_NS}"><foreignObject><button>live</button></foreignObject><a href="javascript:alert(1)"><animate attributeName="href" to="javascript:alert(1)"/><text>t</text></a><use href="https://evil.example/x.svg#a"/><script>alert(1)</script></svg>`,
  },
  { id: 'T-1', label: 'MathML', html: '<math><maction actiontype="statusline"><mtext>m</mtext></maction><mi href="javascript:alert(1)">x</mi></math>' },
  { id: 'T-1', label: 'template', html: '<template><script>alert(1)</script></template><p>t</p>' },
  {
    id: 'T-1',
    label: 'hName=script',
    ast: root({ type: 'paragraph', data: { hName: 'script', hProperties: {}, hChildren: [{ type: 'text', value: 'window.__crowiPwned=1' }] }, children: [] }),
  },
  {
    id: 'T-1',
    label: 'hChildren raw',
    ast: root({ type: 'paragraph', data: { hChildren: [{ type: 'raw', value: '<img src=x onerror="window.__crowiPwned=1">' }] }, children: [] }),
  },
  {
    id: 'T-1',
    label: 'parse repair',
    html: '<table><tr><td><svg><p><style>*{}</style><img src=x onerror=alert(1)></p></svg></td></tr></table><p><b><i>x</b></i>',
  },
  { id: 'T-1', label: 'iframe srcdoc', html: '<iframe srcdoc="<script>parent.__crowiPwned=1</script>"></iframe>' },
  { id: 'T-1', label: 'object / embed', html: '<object data="https://evil.example/x.swf"></object><embed src="https://evil.example/x.swf">' },
  // T-2 submit / navigate
  { id: 'T-2', label: 'form submit', html: '<form action="/api/pages/grant" method="post"><input name="grant" value="1"><button>権限を変更</button></form>' },
  { id: 'T-2', label: 'form attribute', html: '<button form="rename-form" formaction="/api/pages/rename">submit</button><input type="image" src="/x.png">' },
  {
    id: 'T-2',
    label: 'focus steal',
    html: '<p autofocus tabindex="1" contenteditable accesskey="k">focus</p><details open ontoggle="alert(1)"><summary>s</summary>d</details>',
  },
  {
    id: 'T-2',
    label: 'dialog / popover',
    html: '<dialog open>fake dialog</dialog><div popover>pop</div><button popovertarget="x" command="show-modal" commandfor="x">c</button>',
  },
  { id: 'T-2', label: 'meta refresh / base', html: '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">' },
  {
    id: 'T-2',
    label: 'top / parent targets',
    html: '<a href="https://example.com" target="_top">top</a><a href="https://example.com" target="_parent">parent</a><a href="https://example.com" target="named">named</a>',
  },
  {
    id: 'T-2',
    label: 'URL tricks',
    html: '<a href="java&#x09;script:alert(1)">tab</a><a href="&#106;avascript:alert(1)">entity</a><a href=" javascript:alert(1)">space</a><a href="/\\evil.example">backslash</a><a href="//evil.example">proto-relative</a><a href="data:text/html,<script>alert(1)</script>">data</a><a href="vbscript:x">vb</a><a href="JAVASCRIPT:alert(1)">upper</a>',
  },
  // T-3 CSS / dress-up
  { id: 'T-3', label: 'style element', html: '<style>body{display:none} [data-slot=dialog-content]{opacity:0}</style><p>s</p>' },
  {
    id: 'T-3',
    label: 'utility classes',
    html: '<div class="fixed inset-0 z-[9999] peer group bg-background crowi-content-boundary crowi-math-boundary crowi-application-chrome" data-slot="dialog-content" role="dialog" aria-modal="true">cover</div>',
  },
  {
    id: 'T-3',
    label: 'positioning style',
    html: '<div style="position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483647;opacity:0;transform:scale(9);margin:-999px">cover</div>',
  },
  {
    id: 'T-3',
    label: 'style tricks',
    html: '<p style="color:red !important;background:url(https://evil.example/x);width:calc(100% + 9999px);color:var(--x);col\\6f r:red;background-color:expression(alert(1))">x</p>',
  },
  { id: 'T-3', label: 'comment tricks', html: '<p style="posi/**/tion:fixed;z-/**/index:9999;color:re/**/d">x</p>' },
  {
    id: 'T-3',
    label: 'forged aria / id / role',
    html: '<div role="button" aria-labelledby="x" aria-describedby="y" aria-live="assertive" id="permission-panel" name="grant">x</div>',
  },
  {
    id: 'T-3',
    label: 'forged KaTeX wrapper',
    html: '<span class="katex" style="position:fixed;top:-5000px;left:-5000px;z-index:9999;width:99999em"><span class="katex-html" style="position:absolute;margin:-9999em"><a href="/x">link</a><input type="checkbox"><button>b</button>x</span></span>',
  },
  {
    id: 'T-3',
    label: 'forged katex-block wrapper with extra content',
    html: '<div class="katex-block" style="position:fixed"><span class="katex">a</span><form><button>b</button></form></div>',
  },
  // T-4 overlap / id hijack
  { id: 'T-4', label: 'giant overlay', html: '<div style="width:4096px;height:4096px;background-color:white">cover</div>' },
  {
    id: 'T-4',
    label: 'reserved ids',
    html: [
      '<details><summary>s</summary>',
      '<h2 id="_r_5_">a</h2><h2 id="_R_1b_">b</h2><h2 id="radix-_r_1v_">c</h2><h2 id="radix-_R_1b_">d</h2><h2 id="_r_5_-form-item">e</h2>',
      '<section data-section-id="_r_7_">s</section>',
      '</details>',
    ].join(''),
  },
  {
    id: 'T-4',
    label: 'chrome lookalike headings',
    html: '<h2 id="rename-new-path">r</h2><h2 id="delete-page-completely">d</h2><h2 id="reauth-email">e</h2><h2 id="main-content">m</h2><h2 id="comments-heading">c</h2><h2 id="backlinks-heading">b</h2>',
  },
  { id: 'T-4', label: 'svg body selector', html: `<svg xmlns="${SVG_NS}"><style>body{display:none}</style><rect width="10" height="10"/></svg>` },
  // T-6 abnormal / stored
  { id: 'T-6', label: 'foreign namespace svg', html: '<svg xmlns="urn:evil"><rect width="1" height="1"/></svg>' },
  { id: 'T-6', label: 'invalid base64', html: '<img src="data:image/png;base64,@@@">' },
  { id: 'T-6', label: 'svg disguised as png', html: `<img src="data:image/png;base64,${base64Utf8(`<svg xmlns="${SVG_NS}"/>`)}">` },
  { id: 'T-6', label: 'html data url', html: '<img src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">' },
  { id: 'T-6', label: 'percent-encoded svg', html: '<img src="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E">' },
  {
    id: 'T-6',
    label: 'doctype svg',
    html: `<img src="data:image/svg+xml;base64,${base64Utf8(`<!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="${SVG_NS}"><text>&a;</text></svg>`)}">`,
  },
  { id: 'T-6', label: 'srcset', html: '<img src="/a.png" srcset="https://evil.example/x.png 2x" usemap="#m" ismap>' },
];

/** T-6: a valid-namespace data SVG nested 12,000 `<g>` deep, between normal content. */
export function deepDataSvgHtml(depth = 12_000): string {
  const svg = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">${'<g>'.repeat(depth)}<rect width="1" height="1"/>${'</g>'.repeat(depth)}</svg>`;
  return `<img alt="deep" src="data:image/svg+xml;base64,${base64Utf8(svg)}">`;
}

// ---------------------------------------------------------------------------
// L-1 large / deep generators
// ---------------------------------------------------------------------------

/** A shiki-highlighted TypeScript block of `lines` copies of the captured `const answer = 42;` line. */
export function largeCodeAst(lines: number): MdastRoot {
  const lineHtml = SHIKI_ONE_LINE_HTML.slice(SHIKI_ONE_LINE_HTML.indexOf('<span class="line">'), SHIKI_ONE_LINE_HTML.lastIndexOf('</code>'));
  const head = SHIKI_ONE_LINE_HTML.slice(0, SHIKI_ONE_LINE_HTML.indexOf('<span class="line">'));
  const parts: string[] = [];
  for (let i = 0; i < lines; i++) parts.push(lineHtml);
  const last = `<span class="line"><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8">// last line ${lines}</span></span>`;
  return root(html(`${head}${parts.join('\n')}\n${last}</code></pre>`));
}

/** A GFM table of `rows` × `columns` cells reading `cell`, plus a distinct final row. */
export function largeTableAst(rows: number, columns: number): MdastRoot {
  const row = (value: (c: number) => string): MdastNode => ({
    type: 'tableRow',
    children: Array.from({ length: columns }, (_, c) => ({ type: 'tableCell', children: [{ type: 'text', value: value(c) }] })),
  });
  const children: MdastNode[] = [row((c) => `h${c}`)];
  for (let r = 0; r < rows; r++) children.push(row(() => 'cell'));
  children.push(row((c) => `last-${c}`));
  return root({ type: 'table', align: Array.from({ length: columns }, () => null), children });
}

/** `depth` nested blockquotes (root is depth 0), each level adding one mdast level, then a marker paragraph. */
export function deepBlockquoteAst(depth: number, marker = 'deepest'): MdastRoot {
  let node: MdastNode = { type: 'paragraph', children: [{ type: 'text', value: marker }] };
  for (let i = 1; i < depth; i++) node = { type: 'blockquote', children: [node] };
  return root(
    { type: 'paragraph', children: [{ type: 'text', value: 'before' }] },
    node,
    { type: 'paragraph', children: [{ type: 'text', value: 'after' }] },
    {
      type: 'paragraph',
      children: [
        { type: 'text', value: 'note' },
        { type: 'footnoteReference', identifier: 'n', label: 'n' },
      ],
    },
    { type: 'footnoteDefinition', identifier: 'n', label: 'n', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'footnote body' }] }] },
  );
}

/** Raw HTML nested `depth` `<div>` deep inside one html node. */
export function deepRawHtml(depth: number): string {
  return `${'<div>'.repeat(depth)}deep raw${'</div>'.repeat(depth)}`;
}

export const largePageHtmlFixtures = {
  code12k: () => largeCodeAst(12_000),
  table5k: () => largeTableAst(5_000, 10),
  code36k: () => largeCodeAst(36_000),
};
