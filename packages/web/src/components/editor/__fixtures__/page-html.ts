/**
 * Page body HTML fixtures (RFC-0026 §13 D-3 / T table).
 *
 * Producer fixtures are real producer output for the core transforms,
 * captured from this checkout's renderer pipeline (`runPipeline` +
 * `serializeMdast`, empty registry, `mode: 'save'`). Each fixture keeps its
 * input source and capture origin.
 *
 * Hostile fixtures are attacks an EDIT author can store.
 */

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
  'P-5 mention / wikilink': {
    id: 'P-5',
    capturedFrom: 'renderer pipeline core transforms (mentions, wikilinks)',
    source: MENTIONS_CAPTURE.source,
    sidecar: false,
    ast: deepClone(MENTIONS_CAPTURE.ast) as unknown as MdastRoot,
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
