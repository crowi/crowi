/**
 * Corrections to Mermaid's finished SVG, made in the render worker before the string goes to the sanitizer.
 *
 * The sanitizer drops every `style` attribute and every `foreignObject`, and Mermaid relies on both: text
 * alignment, `fill: none` on open paths, legend colors and the colors an author sets with `style` / `classDef`
 * are all inline styles. They cannot become presentation attributes, because any rule in Mermaid's own `<style>`
 * would win over those.
 */

/** Paint and text properties. None of them loads a resource, positions an element or runs anything. */
const MOVED_PROPERTIES = new Set([
  'dominant-baseline',
  'fill',
  'fill-opacity',
  'font-size',
  'font-style',
  'font-weight',
  'opacity',
  'stroke',
  'stroke-dasharray',
  'stroke-opacity',
  'stroke-width',
  'text-anchor',
  'text-decoration',
]);

/**
 * Keywords, numbers, hex colors and `rgb()` / `hsl()`. Without any other function, quote, escape, comment or brace
 * a value cannot name a URL or end its declaration.
 */
const PLAIN_VALUE = /^(?:[-\w#.%+, ]|(?:rgb|hsl)a?\([-\d.%,/ ]*\))+$/;

const IMPORTANT = /\s*!\s*important$/i;

function plainDeclarations(style: string): string {
  let css = '';
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const raw = declaration.slice(colon + 1).trim();
    const value = raw.replace(IMPORTANT, '');
    if (colon === -1 || !MOVED_PROPERTIES.has(property) || !PLAIN_VALUE.test(value)) continue;
    css += `${property}:${value}${value === raw ? '' : ' !important'};`;
  }
  return css;
}

/** Rewrites inline styles as class rules in a `<style>` element, keeping only `MOVED_PROPERTIES` with a `PLAIN_VALUE`. */
export function moveInlineStylesToRules(root: Element): void {
  const classNames = new Map<string, string>();
  for (const el of Array.from(root.getElementsByTagName('*'))) {
    const css = plainDeclarations(el.getAttribute('style') ?? '');
    if (css === '') continue;
    const className = classNames.get(css) ?? `crowi-inline-${classNames.size}`;
    classNames.set(css, className);
    el.setAttribute('class', `${el.getAttribute('class') ?? ''} ${className}`.trim());
  }
  if (classNames.size === 0) return;

  // An inline style wins over every rule of the same priority. Mermaid's rules name the diagram's id once, so
  // naming it twice gives these the same standing.
  const id = `#${root.getAttribute('id')}`;
  const style = root.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'style');
  style.textContent = Array.from(classNames, ([css, className]) => `${id}${id} .${className}{${css}}`).join('');
  root.appendChild(style);
}

/** Mermaid's `sequence.noteMargin` default. */
const NOTE_MARGIN = 10;

/**
 * Mermaid sizes a note over one actor to its text, but a note over several actors only to the distance between
 * them, so a longer text runs out of the box and is cut off at the edge of the image.
 */
function widenNotesToText(root: SVGElement): void {
  const [minX, minY, viewWidth, viewHeight] = (root.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
  let left = minX;
  let right = minX + viewWidth;
  for (const note of Array.from(root.querySelectorAll('g[data-et="note"]'))) {
    const rect = note.querySelector('rect');
    if (!rect) continue;
    const x = Number(rect.getAttribute('x'));
    const width = Number(rect.getAttribute('width'));
    const needed = Math.max(...Array.from(note.querySelectorAll('text'), (text) => text.getBBox().width)) + 2 * NOTE_MARGIN;
    if (!(needed > width)) continue;
    const widenedX = x - (needed - width) / 2;
    rect.setAttribute('x', String(widenedX));
    rect.setAttribute('width', String(needed));
    left = Math.min(left, widenedX - NOTE_MARGIN);
    right = Math.max(right, widenedX + needed + NOTE_MARGIN);
  }
  if (left < minX || right > minX + viewWidth) root.setAttribute('viewBox', `${left} ${minY} ${right - left} ${viewHeight}`);
}

/**
 * A journey section title is an HTML label with an SVG `<text>` fallback. The fallback carries the class that gives
 * the section box its fill, which paints the title in the color of the box behind it.
 */
function uncolorSectionTitles(root: SVGElement): void {
  for (const text of Array.from(root.querySelectorAll('switch > text.journey-section'))) text.setAttribute('class', 'journey-section');
}

/** Runs in the render worker, where `installMermaidDomEnv` provides the DOM and the text measurements. */
export function finishSvg(svg: string): string {
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  // Not well-formed: left for the sanitizer, which rejects it.
  if (root.localName !== 'svg') return svg;
  const svgRoot = root as unknown as SVGElement;
  widenNotesToText(svgRoot);
  uncolorSectionTitles(svgRoot);
  moveInlineStylesToRules(svgRoot);
  return new XMLSerializer().serializeToString(svgRoot);
}
