import { parse as parseCss } from 'postcss';
import valueParser from 'postcss-value-parser';

/**
 * Closed class / inline-style vocabulary for page body HTML.
 *
 * Every class or declaration the page body can carry is one of the values
 * listed here; anything else is dropped. A class or style only selects how a
 * piece of content looks — it never proves where the content came from, so
 * no list here is a reason to skip a check elsewhere.
 */

export type PageStyleProfile = 'general' | 'shiki' | 'placeholder' | 'katex';

const GENERAL_CLASSES: ReadonlySet<string> = new Set([
  'contains-task-list',
  'task-list-item',
  'crowi-frontmatter',
  'crowi-figure',
  'shiki',
  'shiki-themes',
  'github-light',
  'github-dark',
  'line',
  'diagram-embed',
  'mermaid-embed',
  'plantuml-embed',
  'mermaid-error',
  'plantuml-error',
  'crowi-link-card',
  'crowi-link-card-link',
  'crowi-link-card-body',
  'crowi-link-card-title',
  'crowi-link-card-description',
  'crowi-link-card-meta',
  'crowi-link-card-site-name',
  'crowi-link-card-domain',
  'crowi-link-card-image',
  'crowi-link-card-preview-surface',
  'crowi-link-card-preview-message',
]);

const PLACEHOLDER_ERROR_CODES = ['auth', 'rate_limit', 'not_found', 'network', 'timeout', 'unknown', 'blocked', 'busy', 'size-limit', 'dispatch-limit'];

const PLACEHOLDER_CLASSES: ReadonlySet<string> = new Set([
  'crowi-embed-placeholder',
  'crowi-embed-placeholder-fixed',
  'crowi-embed-placeholder-aspect',
  'crowi-embed-placeholder-card',
  'crowi-embed-placeholder-card-small',
  'crowi-embed-placeholder-card-medium',
  'crowi-embed-placeholder-card-large',
  'crowi-embed-placeholder-error',
  'crowi-embed-placeholder-error-label',
  ...PLACEHOLDER_ERROR_CODES.map((code) => `crowi-embed-placeholder-error-${code}`),
]);

const LANGUAGE_CLASS_RE = /^language-[A-Za-z0-9_+-]{1,64}$/;

/** Single-class link markers; kept as the one class they arrive as. */
const LINK_MARKER_CLASSES: ReadonlySet<string> = new Set(['mention', 'wikilink-broken']);

/** Footnote-only classes, accepted only on the matching footnote structure. */
export const FOOTNOTE_CLASSES = {
  section: 'footnotes',
  label: 'sr-only',
  backref: 'data-footnote-backref',
} as const;

const KATEX_SIZE_CLASSES = Array.from({ length: 11 }, (_, i) => [`size${i + 1}`, `reset-size${i + 1}`]).flat();

/**
 * K-1: the classes KaTeX's HTML output uses. Accepted only inside a math root
 * (`span.katex` and its fixed wrappers). `accentunder`, `colorbox`,
 * `delimsizinginner` and `nobreak` are emitted by the pinned KaTeX release
 * for under-accents, `\colorbox`, sized delimiters and `\text` runs.
 */
export const KATEX_HTML_CLASSES: ReadonlySet<string> = new Set([
  'katex-block',
  'katex-inline',
  'katex-error',
  ...KATEX_SIZE_CLASSES,
  ...`latin_fallback cyrillic_fallback armenian_fallback brahmic_fallback georgian_fallback
cjk_fallback hangul_fallback
accent accent-body accent-full amsrm angl anglpad arraycolsep base boldsymbol boxpad
brace-center brace-left brace-right cancel-lap cancel-pad cd-arrow-pad cd-label-left
cd-label-right cd-vert-arrow clap col-align-c col-align-l col-align-r delim-size1
delim-size2 delim-size3 delim-size4 delimcenter delimsizing eqn-num fbox fcolorbox fix fleqn fontsize-ensurer
frac-line halfarrow-left halfarrow-right hbox hdashline hide-tail hline inner katex
katex-display katex-html katex-mathml katex-version large-op leqno llap mainrm mathbb
mathbf mathboldfrak mathboldsf mathcal mathfrak mathit mathitsf mathnormal mathrm
mathscr mathsf mathsfit mathtt mbin mclose mfrac minner mml-eqn-num mop mord mover
mopen mpunct mrel mspace msupsub mtable mtight mtr-glue mult munder newline nulldelimiter
op-limits op-symbol overlay overline overline-line pstrut rlap root rule sizing
small-op smash sout sqrt stretchy strut svg-align tag text textbb textbf
textboldfrak textboldsf textfrak textit textitsf textrm textscr textsf texttt thinbox
underline underline-line vbox vertical-separator vlist vlist-r vlist-s vlist-t
vlist-t2 x-arrow x-arrow-pad
accentunder colorbox delimsizinginner nobreak`.split(/\s+/),
]);

export type ClassContext = {
  /** `pre` / `code` may carry one `language-*` token. */
  language?: boolean;
  /** `a` may carry `mention` / `wikilink-broken`. */
  linkMarker?: boolean;
  /** Inside a math root: K-1 replaces the general set. */
  katex?: boolean;
  /** Extra exact tokens the caller has proven structurally (footnotes). */
  extra?: ReadonlySet<string>;
};

export function classTokens(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').join(' ') : typeof value === 'string' ? value : '';
  const out: string[] = [];
  for (const token of raw.split(/[\t\n\f\r ]+/)) {
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

export function sanitizeClassTokens(value: unknown, context: ClassContext = {}): string[] {
  return classTokens(value).filter((token) => {
    if (context.extra?.has(token)) return true;
    if (context.katex) return KATEX_HTML_CLASSES.has(token);
    if (GENERAL_CLASSES.has(token) || PLACEHOLDER_CLASSES.has(token)) return true;
    if (context.language && LANGUAGE_CLASS_RE.test(token)) return true;
    if (context.linkMarker && LINK_MARKER_CLASSES.has(token)) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const NAMED_COLORS: ReadonlySet<string> = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue
mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred
midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple
rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
whitesmoke yellow yellowgreen`.split(/\s+/),
);

const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DIMENSION_RE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([a-z%]*)$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

type Token = valueParser.Node;

/** Value tokens with whitespace and comments dropped; comments separate tokens, they never join them. */
function significant(nodes: Token[]): Token[] {
  return nodes.filter((n) => n.type !== 'space' && n.type !== 'comment');
}

function parseNumber(text: string): number | null {
  if (!NUMBER_RE.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function formatNumber(n: number): string {
  return String(n);
}

interface Dimension {
  value: number;
  unit: string;
}

function parseDimension(text: string): Dimension | null {
  const match = DIMENSION_RE.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, unit: match[2].toLowerCase() };
}

function colorFunctionArgs(node: valueParser.FunctionNode): string[] | null {
  const parts: string[] = [];
  for (const n of node.nodes) {
    if (n.type === 'space' || n.type === 'comment') continue;
    if (n.type === 'div' && (n.value === ',' || n.value === '/')) {
      parts.push(n.value);
      continue;
    }
    if (n.type !== 'word') return null;
    parts.push(n.value);
  }
  return parts;
}

function channel(text: string, max: number): number | null {
  if (text.endsWith('%')) {
    const n = parseNumber(text.slice(0, -1));
    return n !== null && n >= 0 && n <= 100 ? n : null;
  }
  const n = parseNumber(text);
  return n !== null && n >= 0 && n <= max ? n : null;
}

function hue(text: string): number | null {
  const d = parseDimension(text);
  if (!d || (d.unit !== '' && d.unit !== 'deg')) return null;
  return d.value;
}

function percentage(text: string): number | null {
  if (!text.endsWith('%')) return null;
  const n = parseNumber(text.slice(0, -1));
  return n !== null && n >= 0 && n <= 100 ? n : null;
}

/** rgb()/rgba()/hsl()/hsla() with comma or space syntax and an optional alpha. */
function validColorFunction(node: valueParser.FunctionNode): string | null {
  const name = node.value.toLowerCase();
  if (!['rgb', 'rgba', 'hsl', 'hsla'].includes(name)) return null;
  const args = colorFunctionArgs(node);
  if (!args) return null;
  let values: string[];
  let alpha: string | undefined;
  if (args.includes(',')) {
    values = args.filter((_, i) => i % 2 === 0);
    const separators = args.filter((_, i) => i % 2 === 1);
    if (separators.some((s) => s !== ',')) return null;
    if (values.length === 4) alpha = values.pop();
    if (values.length !== 3) return null;
  } else {
    const slash = args.indexOf('/');
    if (slash >= 0) {
      if (slash !== 3 || args.length !== 5) return null;
      alpha = args[4];
      values = args.slice(0, 3);
    } else {
      values = args;
    }
    if (values.length !== 3) return null;
  }
  if (name.startsWith('rgb')) {
    if (values.some((v) => channel(v, 255) === null)) return null;
  } else if (hue(values[0]) === null || percentage(values[1]) === null || percentage(values[2]) === null) {
    return null;
  }
  if (alpha !== undefined && channel(alpha, 1) === null) return null;
  const body = alpha === undefined ? values.join(', ') : `${values.join(', ')}, ${alpha}`;
  return `${name}(${body})`;
}

function validColor(nodes: Token[]): string | null {
  const tokens = significant(nodes);
  if (tokens.length !== 1) return null;
  const [token] = tokens;
  if (token.type === 'function') return validColorFunction(token);
  if (token.type !== 'word') return null;
  const lower = token.value.toLowerCase();
  if (HEX_COLOR_RE.test(token.value)) return lower;
  if (lower === 'transparent') return 'transparent';
  if (lower === 'currentcolor') return 'currentColor';
  if (NAMED_COLORS.has(lower)) return lower;
  return null;
}

function singleWord(nodes: Token[]): string | null {
  const tokens = significant(nodes);
  if (tokens.length !== 1 || tokens[0].type !== 'word') return null;
  return tokens[0].value;
}

function keyword(allowed: readonly string[]) {
  return (nodes: Token[]): string | null => {
    const word = singleWord(nodes)?.toLowerCase();
    return word !== undefined && allowed.includes(word) ? word : null;
  };
}

interface LengthRule {
  units: Record<string, { min: number; max: number }>;
  keywords?: readonly string[];
}

function lengthWord(word: string, rule: LengthRule): string | null {
  const lower = word.toLowerCase();
  if (rule.keywords?.includes(lower)) return lower;
  const d = parseDimension(word);
  if (!d) return null;
  if (d.unit === '') {
    return d.value === 0 ? '0' : null;
  }
  const bounds = rule.units[d.unit];
  if (!bounds || d.value < bounds.min || d.value > bounds.max) return null;
  return `${formatNumber(d.value)}${d.unit}`;
}

function length(rule: LengthRule, count: { min: number; max: number } = { min: 1, max: 1 }) {
  return (nodes: Token[]): string | null => {
    const tokens = significant(nodes);
    if (tokens.length < count.min || tokens.length > count.max) return null;
    const out: string[] = [];
    for (const token of tokens) {
      if (token.type !== 'word') return null;
      const v = lengthWord(token.value, rule);
      if (v === null) return null;
      out.push(v);
    }
    return out.join(' ');
  };
}

const GENERAL_LENGTH: LengthRule = {
  units: { px: { min: 0, max: 4096 }, '%': { min: 0, max: 100 }, em: { min: 0, max: 100 }, rem: { min: 0, max: 100 } },
};
const GENERAL_SIZE: LengthRule = { ...GENERAL_LENGTH, keywords: ['auto'] };
const PLACEHOLDER_SIZE: LengthRule = { units: { px: { min: 0, max: 4096 } } };
const KATEX_NON_NEGATIVE: LengthRule = { units: { em: { min: 0, max: 1000 }, px: { min: 0, max: 16384 } } };
const KATEX_SIGNED: LengthRule = { units: { em: { min: -1000, max: 1000 }, px: { min: -16384, max: 16384 } } };
const KATEX_WIDTH: LengthRule = { units: { ...KATEX_NON_NEGATIVE.units, '%': { min: 100, max: 100 } } };

const BORDER_STYLES = ['none', 'solid', 'dashed', 'dotted', 'double'] as const;
const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function textDecorationLine(nodes: Token[]): string | null {
  const tokens = significant(nodes);
  if (tokens.length === 0 || tokens.some((t) => t.type !== 'word')) return null;
  const words = tokens.map((t) => t.value.toLowerCase());
  if (words.length === 1 && words[0] === 'none') return 'none';
  if (words.some((w) => w !== 'underline' && w !== 'line-through') || new Set(words).size !== words.length) return null;
  return words.join(' ');
}

function fontWeight(nodes: Token[]): string | null {
  const word = singleWord(nodes)?.toLowerCase();
  if (word === 'normal' || word === 'bold') return word;
  if (word && /^[1-9]00$/.test(word)) return word;
  return null;
}

function aspectRatio(nodes: Token[]): string | null {
  const word = singleWord(nodes);
  if (word === null) return null;
  const n = parseNumber(word);
  return n !== null && n >= 0.05 && n <= 20 ? formatNumber(n) : null;
}

type Validator = (nodes: Token[]) => string | null;

const GENERAL_RULES: Record<string, Validator> = {
  color: validColor,
  'background-color': validColor,
  'font-weight': fontWeight,
  'font-style': keyword(['normal', 'italic', 'oblique']),
  'text-decoration-line': textDecorationLine,
  'text-align': keyword(['left', 'center', 'right', 'justify']),
  width: length(GENERAL_SIZE),
  height: length(GENERAL_SIZE),
  'max-width': length(GENERAL_LENGTH),
  'max-height': length(GENERAL_LENGTH),
  'border-width': length(GENERAL_LENGTH, { min: 1, max: 4 }),
  'border-style': keyword(BORDER_STYLES),
  'border-color': validColor,
  ...Object.fromEntries(
    SIDES.flatMap((side) => [
      [`padding-${side}`, length(GENERAL_LENGTH)],
      [`border-${side}-width`, length(GENERAL_LENGTH)],
      [`border-${side}-style`, keyword(BORDER_STYLES)],
      [`border-${side}-color`, validColor],
    ]),
  ),
};

const SHIKI_RULES: Record<string, Validator> = {
  ...GENERAL_RULES,
  ...Object.fromEntries(
    (['light', 'dark'] as const).flatMap((theme) => [
      [`--shiki-${theme}`, validColor],
      [`--shiki-${theme}-bg`, validColor],
      [`--shiki-${theme}-font-style`, keyword(['normal', 'italic'])],
      [`--shiki-${theme}-font-weight`, keyword(['normal', 'bold'])],
      [`--shiki-${theme}-text-decoration`, keyword(['none', 'underline', 'line-through'])],
    ]),
  ),
};

const PLACEHOLDER_RULES: Record<string, Validator> = {
  ...GENERAL_RULES,
  width: length(PLACEHOLDER_SIZE),
  height: length(PLACEHOLDER_SIZE),
  'aspect-ratio': aspectRatio,
};

const KATEX_TEXT_SHADOW = '0.02em 0.01em 0.04px';

const KATEX_RULES: Record<string, Validator> = {
  color: validColor,
  'background-color': validColor,
  'border-color': validColor,
  'border-style': keyword(BORDER_STYLES),
  'border-right-style': keyword(BORDER_STYLES),
  'border-width': length(KATEX_NON_NEGATIVE),
  'border-top-width': length(KATEX_NON_NEGATIVE),
  'border-bottom-width': length(KATEX_NON_NEGATIVE),
  'border-right-width': length(KATEX_NON_NEGATIVE),
  width: length(KATEX_WIDTH),
  'min-width': length(KATEX_WIDTH),
  height: length(KATEX_NON_NEGATIVE),
  'padding-left': length(KATEX_NON_NEGATIVE),
  margin: length(KATEX_SIGNED, { min: 1, max: 4 }),
  'margin-left': length(KATEX_SIGNED),
  'margin-right': length(KATEX_SIGNED),
  'margin-top': length(KATEX_SIGNED),
  top: length(KATEX_SIGNED),
  bottom: length(KATEX_SIGNED),
  left: length(KATEX_SIGNED),
  'vertical-align': length(KATEX_SIGNED),
  position: keyword(['relative']),
  'text-shadow': (nodes) => {
    const words = significant(nodes);
    if (words.some((w) => w.type !== 'word')) return null;
    return words.map((w) => w.value).join(' ') === KATEX_TEXT_SHADOW ? KATEX_TEXT_SHADOW : null;
  },
};

const PROFILE_RULES: Record<PageStyleProfile, Record<string, Validator>> = {
  general: GENERAL_RULES,
  shiki: SHIKI_RULES,
  placeholder: PLACEHOLDER_RULES,
  katex: KATEX_RULES,
};

/** CSS functions that load, compute or reference outside values; any of these rejects the declaration. */
const FORBIDDEN_FUNCTIONS = new Set(['url', 'expression', 'attr', 'env', 'calc', 'min', 'max', 'clamp', 'var', 'image', 'image-set', 'src']);

function containsForbiddenFunction(nodes: Token[]): boolean {
  let found = false;
  valueParser.walk(nodes, (node) => {
    if (node.type === 'function' && FORBIDDEN_FUNCTIONS.has(node.value.toLowerCase())) found = true;
  });
  return found;
}

function toKebab(key: string): string {
  if (key.startsWith('--')) return key;
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function declarationsFromInput(input: unknown): Array<{ prop: string; value: string; important: boolean }> | null {
  if (typeof input === 'string') {
    let root: ReturnType<typeof parseCss>;
    try {
      root = parseCss(input);
    } catch {
      return null;
    }
    const out: Array<{ prop: string; value: string; important: boolean }> = [];
    for (const node of root.nodes) {
      if (node.type !== 'decl') continue;
      out.push({ prop: node.prop, value: node.value, important: Boolean(node.important) });
    }
    return out;
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const out: Array<{ prop: string; value: string; important: boolean }> = [];
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      out.push({ prop: toKebab(key), value: String(value), important: false });
    }
    return out;
  }
  return null;
}

/**
 * Validate an inline style (string or style object) against one profile and
 * return a freshly serialised declaration list, or `undefined` when nothing
 * survives. The profile only widens which declarations are allowed; every
 * declaration is checked regardless of profile.
 */
export function sanitizePageStyle(input: unknown, profile: PageStyleProfile): string | undefined {
  const declarations = declarationsFromInput(input);
  if (!declarations) return undefined;
  const rules = PROFILE_RULES[profile];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { prop: rawProp, value, important } of declarations) {
    if (important) continue;
    if (rawProp.includes('\\') || value.includes('\\')) continue;
    if (/!\s*important/i.test(value)) continue;
    const prop = rawProp.startsWith('--') ? rawProp : rawProp.toLowerCase();
    if (!Object.hasOwn(rules, prop)) continue;
    const parsed = valueParser(value);
    if (containsForbiddenFunction(parsed.nodes)) continue;
    const normalized = rules[prop](parsed.nodes);
    if (normalized === null) continue;
    // Last declaration wins, the same as the browser would apply them.
    if (seen.has(prop)) {
      const index = out.findIndex((d) => d.startsWith(`${prop}:`));
      if (index >= 0) out.splice(index, 1);
    }
    seen.add(prop);
    out.push(`${prop}:${normalized}`);
  }
  return out.length > 0 ? out.join(';') : undefined;
}
