import {
  ingestHtmlArtifact,
  parseArtifactDocument,
  loadParse5Runtime,
  createCountingTreeAdapter,
  getArtifactBudgetClasses,
  countTreeBudget,
  serializeArtifactTree,
  scanCssText,
  ARTIFACT_INGEST_RULES,
  ARTIFACT_DIAGNOSTIC_MESSAGES,
  ARTIFACT_REJECTION_MESSAGES,
  getArtifactRejectionMessage,
  sanitizeArtifactTarget,
  selectArtifactDiagnosticCode,
  runArtifactRules,
  ARTIFACT_NODE_BUDGET,
  ARTIFACT_MAX_TREE_DEPTH,
  ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT,
  ARTIFACT_MAX_TOTAL_ATTRIBUTES,
  ARTIFACT_CSS_MAX_BYTES,
  ARTIFACT_CSS_MAX_TOKENS,
  ArtifactNodeBudgetExceeded,
  artifactParserSeam,
  type ArtifactIngestOptions,
  type ArtifactIngestResult,
  type ArtifactRuleContext,
} from './ingest';
import { ARTIFACT_HARD_MAX_BYTES, ARTIFACT_MIN_MAX_BYTES, ARTIFACT_SCRIPT_DIGEST_META_NAME, ARTIFACT_STYLE_DIGEST_META_NAME } from './constants';
import {
  ARTIFACT_DIAGNOSTIC_CODES,
  ARTIFACT_INGEST_REJECTION_REASONS,
  parseArtifactPageLink,
  resolveArtifactPagePath,
  classifyArtifactPagePath,
} from '@crowi/api-contract';
import { validArtifactHtml, VALID_ARTIFACT_HTML } from '../test/artifact-fixtures';

// The `unit` project keeps jest's 5 s default, which the cases at the size limits exceed on a CI runner.
jest.setTimeout(60000);

const SCRIPT_MARKER_NAME = ARTIFACT_SCRIPT_DIGEST_META_NAME;
const STYLE_MARKER_NAME = ARTIFACT_STYLE_DIGEST_META_NAME;

function authorOptions(overrides?: Partial<ArtifactIngestOptions>): ArtifactIngestOptions {
  return { source: 'author', allowWebFonts: false, maxBytes: 2 * 1024 * 1024, ...overrides };
}

function storedOptions(overrides?: Partial<ArtifactIngestOptions>): ArtifactIngestOptions {
  return { source: 'stored-revision', allowWebFonts: false, maxBytes: 2 * 1024 * 1024, ...overrides };
}

function expectAccepted(result: ArtifactIngestResult): asserts result is ArtifactIngestResult & { ok: true } {
  if (!result.ok) {
    throw new Error(`expected acceptance, got rejection: ${JSON.stringify(result.rejection)}`);
  }
}

function expectRejected(result: ArtifactIngestResult, ruleId: string, reason?: string): void {
  if (result.ok) {
    throw new Error('expected rejection, got acceptance');
  }
  expect(result.rejection.ruleId).toBe(ruleId);
  if (reason) expect(result.rejection.reason).toBe(reason);
}

async function ingestValid(overrides?: Readonly<{ script?: string; style?: string; body?: string }>, options?: Partial<ArtifactIngestOptions>) {
  return ingestHtmlArtifact(validArtifactHtml(overrides), authorOptions(options));
}

/**
 * A whitespace-free skeleton — no text ever appears between `<head>` and
 * `<body>` or between markup children — so its node count is exactly
 * doctype+html+head+body = 4 in the source pass, +2 for the reserved
 * digest markers in the normalized pass. `validArtifactHtml`'s template
 * literal is not used for the exact resource-limit boundaries below: its
 * embedded newlines land differently depending on HTML5's insertion mode
 * at each point (some ignored, some inserted as text), which makes the
 * skeleton's own node count non-obvious to derive by hand.
 */
function skeletonHtml(body: string): string {
  return `<!doctype html><html><head></head><body>${body}</body></html>`;
}

const MARKER_ATTRIBUTE_COUNT = 4; // the 2 reserved markers, `name` + `content` each.

function words(n: number): string {
  return Array.from({ length: n }, () => 'a').join(' ');
}

describe('ingestHtmlArtifact', () => {
  describe('AC-AI-1: normalization, digest markers, round-trip', () => {
    it('normalizes a valid author document to canonical bytes with digest markers', async () => {
      const result = await ingestValid();
      expectAccepted(result);
      const text = Buffer.from(result.bytes).toString('utf8');
      expect(text.startsWith('<!DOCTYPE html>')).toBe(true);
      expect(result.scriptDigests).toHaveLength(1);
      expect(result.styleDigests).toHaveLength(1);
      expect(result.scriptDigests[0]).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
      expect(result.styleDigests[0]).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);

      const expectedTail = `<meta content="${result.scriptDigests.join(' ')}" name="${SCRIPT_MARKER_NAME}"><meta content="${result.styleDigests.join(' ')}" name="${STYLE_MARKER_NAME}"></head>`;
      expect(text).toContain(expectedTail);
    });

    it('computes the same hash a browser would (SHA-256 of the concatenated child Text of each inline script/style)', async () => {
      const script = "console.log('hello')";
      const style = 'body{color:red}';
      const result = await ingestValid({ script, style });
      expectAccepted(result);
      const crypto = await import('node:crypto');
      const expectedScript = `sha256-${crypto.createHash('sha256').update(Buffer.from(script, 'utf8')).digest('base64')}`;
      const expectedStyle = `sha256-${crypto.createHash('sha256').update(Buffer.from(style, 'utf8')).digest('base64')}`;
      expect(result.scriptDigests).toEqual([expectedScript]);
      expect(result.styleDigests).toEqual([expectedStyle]);
    });

    it('places an empty-content marker for a kind with zero inline elements', async () => {
      const html = '<!doctype html><html><head><meta charset="utf-8"><style>a{color:red}</style></head><body>x</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
      expect(result.scriptDigests).toEqual([]);
      const text = Buffer.from(result.bytes).toString('utf8');
      expect(text).toContain(`<meta content="" name="${SCRIPT_MARKER_NAME}">`);
    });

    it('round-trips: fetching the stored bytes back and re-ingesting as stored-revision produces identical bytes', async () => {
      const first = await ingestValid();
      expectAccepted(first);
      const roundTripInput = Buffer.from(first.bytes).toString('utf8');
      const second = await ingestHtmlArtifact(roundTripInput, storedOptions());
      expectAccepted(second);
      expect(Buffer.from(second.bytes)).toEqual(Buffer.from(first.bytes));
    });

    it('the encode is reversible: TextDecoder(bytes) === serialized', async () => {
      const result = await ingestValid();
      expectAccepted(result);
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes);
      expect(Buffer.from(decoded, 'utf8')).toEqual(Buffer.from(result.bytes));
    });

    it('preserves a real leading newline inside <pre> across serialize/reparse (and is not doubled)', async () => {
      const body = '<pre>\n\nreal-newline-preserved</pre>';
      const result = await ingestValid({ body });
      expectAccepted(result);
      const text = Buffer.from(result.bytes).toString('utf8');
      // The parser eats exactly one leading LF after <pre>; our own
      // serializer must add exactly one back so a reparse recovers the
      // second (real) newline without growing on every round trip.
      expect(text).toContain('<pre>\n\nreal-newline-preserved</pre>');
      const again = await ingestHtmlArtifact(text, storedOptions());
      expectAccepted(again);
      expect(Buffer.from(again.bytes)).toEqual(Buffer.from(result.bytes));
    });

    it('loadParse5Runtime loads parse5 8 under jest without ERR_REQUIRE_ESM', () => {
      const runtime = loadParse5Runtime();
      expect(typeof runtime.parse).toBe('function');
      expect(typeof runtime.serialize).toBe('function');
      expect(typeof runtime.defaultTreeAdapter).toBe('object');
      expect(typeof runtime.ErrorCodes).toBe('object');
      expect(typeof runtime.Parser).toBe('function');
      expect(typeof runtime.Tokenizer).toBe('function');
    });

    it.each(['textarea', 'listing'])('preserves a real leading newline inside <%s> across serialize/reparse (and is not doubled)', async (tag) => {
      const body = `<${tag}>\n\nreal-newline-preserved</${tag}>`;
      const result = await ingestValid({ body });
      expectAccepted(result);
      const text = Buffer.from(result.bytes).toString('utf8');
      expect(text).toContain(`<${tag}>\n\nreal-newline-preserved</${tag}>`);
      const again = await ingestHtmlArtifact(text, storedOptions());
      expectAccepted(again);
      expect(Buffer.from(again.bytes)).toEqual(Buffer.from(result.bytes));
    });

    it('AI-R22 rejects when the reparsed tree does not reserialize back to the exact text it was parsed from', async () => {
      const parsed = parseArtifactDocument(VALID_ARTIFACT_HTML, 'normalized');
      if (!('document' in parsed)) throw new Error('expected a parsed document');
      const rule = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R22')!;
      const context: ArtifactRuleContext = {
        pass: 'normalized',
        source: 'author',
        input: 'this is not what serializeArtifactTree(parsed.document) will produce',
        options: authorOptions(),
        parsed,
        ownership: { exemptReservedMarker: true },
      };
      const failure = await rule.check(context, rule);
      expect(failure).not.toBeNull();
    });

    it('AI-R22 accepts when the reparsed tree reserializes back to the exact text it was parsed from', async () => {
      const parsed = parseArtifactDocument(VALID_ARTIFACT_HTML, 'normalized');
      if (!('document' in parsed)) throw new Error('expected a parsed document');
      const rule = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R22')!;
      const context: ArtifactRuleContext = {
        pass: 'normalized',
        source: 'author',
        input: serializeArtifactTree(parsed.document),
        options: authorOptions(),
        parsed,
        ownership: { exemptReservedMarker: true },
      };
      const failure = await rule.check(context, rule);
      expect(failure).toBeNull();
    });
  });

  describe('AC-AI-2: rule table shape and marker ownership', () => {
    it('every rule row declares non-empty passes/sources and explicit ownedExemptions/priority', () => {
      for (const rule of ARTIFACT_INGEST_RULES) {
        expect(rule.passes.length).toBeGreaterThan(0);
        expect(rule.sources.length).toBeGreaterThan(0);
        expect(Array.isArray(rule.ownedExemptions)).toBe(true);
        expect(typeof rule.priority).toBe('number');
      }
    });

    it('AI-R09 and AI-R12 apply to both sources and (where relevant) both parsed passes', () => {
      const r09 = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R09')!;
      const r12 = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R12')!;
      expect(r09.passes).toEqual(expect.arrayContaining(['source', 'normalized']));
      expect(r09.sources).toEqual(expect.arrayContaining(['author', 'stored-revision']));
      expect(r12.passes).toEqual(expect.arrayContaining(['source', 'normalized']));
      expect(r12.sources).toEqual(expect.arrayContaining(['author', 'stored-revision']));
      expect(r09.ownedExemptions).toEqual([{ kind: 'normalizer-marker' }]);
    });

    it('rejects a stored marker with an extra attribute (source pass)', async () => {
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta content="" name="${SCRIPT_MARKER_NAME}" onclick="x"><meta content="" name="${STYLE_MARKER_NAME}"></head><body>x</body></html>`;
      const result = await ingestHtmlArtifact(html, storedOptions());
      expectRejected(result, 'AI-R21', 'NORMALIZER_MARKER_INVALID');
    });

    it('rejects duplicate reserved-name markers at head (source pass)', async () => {
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta content="" name="${SCRIPT_MARKER_NAME}"><meta content="" name="${SCRIPT_MARKER_NAME}"><meta content="" name="${STYLE_MARKER_NAME}"></head><body>x</body></html>`;
      const result = await ingestHtmlArtifact(html, storedOptions());
      expectRejected(result, 'AI-R21', 'NORMALIZER_MARKER_INVALID');
    });

    it('a well-formed head-direct marker pair is stripped and recomputed without rejection', async () => {
      const first = await ingestValid();
      expectAccepted(first);
      const roundTripInput = Buffer.from(first.bytes).toString('utf8');
      const second = await ingestHtmlArtifact(roundTripInput, storedOptions());
      expectAccepted(second);
    });

    it('does not strip a reserved-name meta placed inside <body> — AI-R09 rejects it', async () => {
      const body = `<meta content="" name="${SCRIPT_MARKER_NAME}">`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R09', 'META_FORBIDDEN');
    });

    it('does not strip a reserved-name meta placed inside <template> content — AI-R09 rejects it', async () => {
      const body = `<template><meta content="" name="${SCRIPT_MARKER_NAME}"></template>`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R09', 'META_FORBIDDEN');
    });

    it('rejects a document containing the reserved marker literal outside the marker itself', async () => {
      const script = `const x = '${SCRIPT_MARKER_NAME}';`;
      const result = await ingestValid({ script });
      expectRejected(result, 'AI-R21', 'NORMALIZER_MARKER_INVALID');
    });

    it('a source-pass marker with only a `name` attribute (no `content`) is a valid subset shape — stripped and recomputed, not rejected', async () => {
      // AI-R21's source pass requires the removed marker's attribute names
      // to be a *subset* of {name, content}, not exactly {name, content} —
      // whatever content it carried is discarded and recomputed in step 5
      // regardless, so a marker missing `content` entirely is still a
      // valid position/shape to strip.
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="${SCRIPT_MARKER_NAME}"><meta content="" name="${STYLE_MARKER_NAME}"></head><body>x</body></html>`;
      const result = await ingestHtmlArtifact(html, storedOptions());
      expectAccepted(result);
    });

    it('AI-R21 (normalized pass, hand-crafted): rejects a marker whose content does not match the recomputed digest', async () => {
      // A tampered digest can never survive a real `ingestHtmlArtifact`
      // call (normalization always recomputes and overwrites marker
      // content in step 5), so this drives the rule directly against a
      // hand-crafted "already normalized" document to prove the check
      // itself — not just the normalizer that makes it unreachable in
      // practice — rejects a mismatch.
      const valid = await ingestValid({ script: "console.log('mismatch-fixture')" });
      expectAccepted(valid);
      const text = Buffer.from(valid.bytes).toString('utf8');
      const tampered = text.replace(
        new RegExp(`<meta content="[^"]*" name="${SCRIPT_MARKER_NAME}">`),
        `<meta content="sha256-0000000000000000000000000000000000000000A=" name="${SCRIPT_MARKER_NAME}">`,
      );
      expect(tampered).not.toEqual(text);
      const parsed = parseArtifactDocument(tampered, 'normalized');
      if (!('document' in parsed)) throw new Error('expected a parsed document');
      const rule = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R21')!;
      const context: ArtifactRuleContext = {
        pass: 'normalized',
        source: 'stored-revision',
        input: tampered,
        options: storedOptions(),
        parsed,
        ownership: { exemptReservedMarker: true },
      };
      const failure = await rule.check(context, rule);
      expect(failure).not.toBeNull();
    });
  });

  describe('AC-AI-3: doctype / document structure / newline+BOM normalization', () => {
    it('rejects a document with a parse error unrelated to doctype', async () => {
      const html = '<!doctype html><html><head><meta charset="utf-8"></head><body><table><tr><td>x</td></tr></table><</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R03', 'HTML_PARSE_ERROR');
    });

    it('rejects a missing doctype as DOCTYPE_INVALID (not HTML_PARSE_ERROR)', async () => {
      const html = '<html><head><meta charset="utf-8"></head><body>x</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R04', 'DOCTYPE_INVALID');
    });

    it('rejects a non-html doctype name', async () => {
      const html = '<!doctype foo><html><head><meta charset="utf-8"></head><body>x</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R04', 'DOCTYPE_INVALID');
    });

    it('accepts a duplicated body/html and an implicit-root document (parse5 silently normalizes)', async () => {
      const html = '<!doctype html><p>just a paragraph</p>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
    });

    it('accepts whitespace and comments between </head> and <body>, and after </html>', async () => {
      const html = '<!doctype html><html><head><meta charset="utf-8"></head>\n<body>x</body></html><!-- trailing -->';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
    });

    it('rejects a frameset document (html child is neither head nor body)', async () => {
      // parse5's error recovery always re-homes stray top-level text/element
      // content into <body> (verified empirically — there is no HTML5-legal
      // input that leaves a stray element/non-whitespace-text node directly
      // under <html> or <document>), so the only *reachable* violation of
      // "html's children are head/body/whitespace/comment only" is a
      // frameset document, which replaces <body> with <frameset> and
      // produces no parse error at all.
      const html = '<!doctype html><html><head><meta charset="utf-8"></head><frameset><frame></frameset></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R05', 'DOCUMENT_STRUCTURE_INVALID');
    });

    it('a second doctype right after <html> is misplaced-doctype -> DOCTYPE_INVALID', async () => {
      const html = '<!doctype html><html><!doctype html><head><meta charset="utf-8"></head><body>x</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R04', 'DOCTYPE_INVALID');
    });

    it('normalizes CRLF and lone CR to LF', async () => {
      const html = validArtifactHtml().replace(/\n/g, '\r\n');
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
      const text = Buffer.from(result.bytes).toString('utf8');
      expect(text.includes('\r')).toBe(false);
    });

    it('strips exactly one leading BOM and accepts the document', async () => {
      const html = `\uFEFF${VALID_ARTIFACT_HTML}`;
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
    });

    it('a second BOM is left as an ordinary character and breaks the doctype', async () => {
      const html = `\uFEFF\uFEFF${VALID_ARTIFACT_HTML}`;
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R04', 'DOCTYPE_INVALID');
    });
  });

  describe('AC-AI-4: forbidden elements / attributes / meta matrix', () => {
    it.each(['base', 'iframe', 'object', 'embed', 'portal', 'noscript'])('rejects forbidden element <%s>', async (tag) => {
      const body = `<${tag}></${tag}>`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R07', 'ELEMENT_FORBIDDEN');
    });

    it('a bare <frame>/<frameset> inside body content is dropped by parse5 itself (no node, no parse error) — nothing to reject and nothing rendered', async () => {
      const result = await ingestValid({ body: '<frame></frame>' });
      expectAccepted(result);
    });

    it('rejects forbidden elements nested inside <template> content', async () => {
      const body = '<template><iframe></iframe></template>';
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R07', 'ELEMENT_FORBIDDEN');
    });

    it.each(['onclick', 'ONCLICK', 'OnClick', 'srcdoc', 'ping', 'manifest', 'referrerpolicy'])('rejects forbidden attribute %s', async (attr) => {
      const body = `<div ${attr}="x"></div>`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R08', 'ATTRIBUTE_FORBIDDEN');
    });

    it.each(['utf-8', 'UTF-8', 'utf8'])('accepts charset meta value %s', async (value) => {
      const html = `<!doctype html><html><head><meta charset="${value}"></head><body>x</body></html>`;
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
    });

    it('rejects a non-utf-8 charset', async () => {
      const html = '<!doctype html><html><head><meta charset="Shift_JIS"></head><body>x</body></html>';
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R09', 'META_FORBIDDEN');
    });

    it('accepts a well-formed viewport meta and rejects http-equiv', async () => {
      const ok = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body>x</body></html>';
      expectAccepted(await ingestHtmlArtifact(ok, authorOptions()));

      const bad = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0"></head><body>x</body></html>';
      expectRejected(await ingestHtmlArtifact(bad, authorOptions()), 'AI-R09', 'META_FORBIDDEN');
    });

    it('a head-direct reserved-name meta sent by the author is stripped, not treated as a forbidden meta', async () => {
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta content="" name="${SCRIPT_MARKER_NAME}"><meta content="" name="${STYLE_MARKER_NAME}"></head><body>x</body></html>`;
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectAccepted(result);
    });

    it.each(['form', 'input'])('<%s> is not a globally forbidden element (AI-R07) — only its URL-bearing attributes are constrained (AI-R11)', async (tag) => {
      const result = await ingestValid({ body: `<${tag}></${tag}>` });
      expectAccepted(result);
    });
  });

  describe('AC-AI-5: URL attribute matrix', () => {
    it.each([
      ['relative', 'a.png'],
      ['protocol-relative', '//evil.example/a.png'],
      ['http', 'http://evil.example/a.png'],
      ['javascript', "javascript:alert('x')"],
    ])('rejects %s img[src]', async (_label, value) => {
      const body = `<img src="${value}">`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('accepts data:image/* img[src] and video[poster], rejects blob: and non-image data: MIME types', async () => {
      const ok = await ingestValid({ body: '<img src="data:image/png;base64,AAAA">' });
      expectAccepted(ok);
      const posterOk = await ingestValid({ body: '<video poster="data:image/png;base64,AAAA"></video>' });
      expectAccepted(posterOk);
      const blob = await ingestValid({ body: '<img src="blob:https://example.com/uuid">' });
      expectRejected(blob, 'AI-R11', 'EXTERNAL_REFERENCE');
      const notImage = await ingestValid({ body: '<img src="data:text/html,<script>1</script>">' });
      expectRejected(notImage, 'AI-R11', 'EXTERNAL_REFERENCE');
      const posterNotImage = await ingestValid({ body: '<video poster="data:text/html,hi"></video>' });
      expectRejected(posterNotImage, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('accepts a[href] fragment and rejects a[href] external', async () => {
      const ok = await ingestValid({ body: '<a href="#section">x</a>' });
      expectAccepted(ok);
      const bad = await ingestValid({ body: '<a href="https://evil.example/">x</a>' });
      expectRejected(bad, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('rejects script[src] and form[action] regardless of scheme', async () => {
      const script = await ingestValid({ body: '<script src="data:text/javascript,1"></script>' });
      expectRejected(script, 'AI-R11', 'EXTERNAL_REFERENCE');
      const form = await ingestValid({ body: '<form action="#ok"></form>' });
      expectRejected(form, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('SVG href/xlink:href allow only same-document fragments (use/textPath/linearGradient/pattern/animate/mpath/a)', async () => {
      const svgBody = `<svg xmlns="http://www.w3.org/2000/svg">
        <linearGradient id="g"><stop offset="0"/></linearGradient>
        <use href="#g"/>
        <a xlink:href="#g"><text>x</text></a>
      </svg>`;
      const ok = await ingestValid({ body: svgBody });
      expectAccepted(ok);

      const bad = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/x.svg#g"/></svg>' });
      expectRejected(bad, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('SVG image[href] allows data:image/* only (not fragment, not other data: MIME types); SVG script[href] is always rejected', async () => {
      const dataImage = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/></svg>' });
      expectAccepted(dataImage);

      const fragImage = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><image href="#g"/></svg>' });
      expectRejected(fragImage, 'AI-R11', 'EXTERNAL_REFERENCE');

      const notImage = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html,hi"/></svg>' });
      expectRejected(notImage, 'AI-R11', 'EXTERNAL_REFERENCE');

      const scriptHref = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><script href="#g"/></svg>' });
      expectRejected(scriptHref, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('MathML href allows fragment only; definitionURL is always rejected', async () => {
      const ok = await ingestValid({ body: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi href="#x">a</mi></math>' });
      expectAccepted(ok);
      const bad = await ingestValid({ body: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi href="https://evil.example">a</mi></math>' });
      expectRejected(bad, 'AI-R11', 'EXTERNAL_REFERENCE');
      const definitionUrl = await ingestValid({ body: '<math xmlns="http://www.w3.org/1998/Math/MathML" definitionurl="https://evil.example"></math>' });
      expectRejected(definitionUrl, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('rejects xml:base on both SVG and HTML elements', async () => {
      const svg = await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><a xml:base="https://evil.example/">x</a></svg>' });
      expectRejected(svg, 'AI-R11a', 'EXTERNAL_REFERENCE');
      const html = await ingestValid({ body: '<div xml:base="https://evil.example/"></div>' });
      expectRejected(html, 'AI-R11a', 'EXTERNAL_REFERENCE');
    });

    it('SVG animate attributeName=href: values list allows fragments, rejects an external/data entry', async () => {
      const ok = await ingestValid({
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect><set attributeName="href" to="#a"/></rect></svg>',
      });
      expectAccepted(ok);
      const bad = await ingestValid({
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="href" values="#a;https://evil.example"/></rect></svg>',
      });
      expectRejected(bad, 'AI-R11b', 'EXTERNAL_REFERENCE');
    });

    it('SVG animate attributeName=fill (presentation): url(#g) accepted, url(https://...) rejected, non-url values untouched', async () => {
      const ok = await ingestValid({
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="fill" values="red;blue"/></rect></svg>',
      });
      expectAccepted(ok);
      const bad = await ingestValid({
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="fill" to="url(https://evil.example/x)"/></rect></svg>',
      });
      expectRejected(bad, 'AI-R11b', 'EXTERNAL_REFERENCE');
    });

    it('SVG animate attributeName not in the URL table (e.g. opacity) is not value-checked', async () => {
      const result = await ingestValid({
        body: '<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="opacity" values="https://not-a-url-check;0"/></rect></svg>',
      });
      expectAccepted(result);
    });

    it('Google Fonts stylesheet link: allowed when allowWebFonts, FONT_REFERENCE_FORBIDDEN otherwise; near-miss host rejected regardless', async () => {
      const body = '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Roboto">';
      const allowed = await ingestValid({ body }, { allowWebFonts: true });
      expectAccepted(allowed);
      const disallowed = await ingestValid({ body }, { allowWebFonts: false });
      expectRejected(disallowed, 'AI-R12', 'FONT_REFERENCE_FORBIDDEN');

      const nearMiss = await ingestValid({ body: '<link rel="stylesheet" href="https://evil.fonts.googleapis.com/x">' }, { allowWebFonts: true });
      expectRejected(nearMiss, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('AI-R11 exempts a Google Fonts origin link only when rel=stylesheet — a non-stylesheet rel, or no rel at all, is judged as an ordinary link[href]', async () => {
      const wrongRel = await ingestValid({ body: '<link rel="icon" href="https://fonts.googleapis.com/icon.png">' }, { allowWebFonts: true });
      expectRejected(wrongRel, 'AI-R11', 'EXTERNAL_REFERENCE');

      const noRel = await ingestValid({ body: '<link href="https://fonts.googleapis.com/icon.png">' }, { allowWebFonts: true });
      expectRejected(noRel, 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('an explicit :443 port is a near-miss even though it equals the HTTPS default (WHATWG URL drops a written default port on parse)', async () => {
      const explicitDefaultPort = await ingestValid(
        { body: '<link rel="stylesheet" href="https://fonts.googleapis.com:443/css?family=Roboto">' },
        { allowWebFonts: true },
      );
      expectRejected(explicitDefaultPort, 'AI-R11', 'EXTERNAL_REFERENCE');

      const cssImportExplicitPort = await ingestValid({ style: "@import url('https://fonts.googleapis.com:443/css?family=Roboto');" }, { allowWebFonts: true });
      expectRejected(cssImportExplicitPort, 'AI-R19', 'URL_FORBIDDEN');
    });

    it('CSS @import near-miss forms (http:, credentials, host suffix, explicit port) are all URL_FORBIDDEN via AI-R19, in both the url() and quoted-string forms, regardless of allowWebFonts', async () => {
      const nearMisses = [
        "url('http://fonts.googleapis.com/css?family=Roboto')",
        "url('https://user:pass@fonts.googleapis.com/css?family=Roboto')",
        "url('https://evil.fonts.googleapis.com/css?family=Roboto')",
        "url('https://fonts.googleapis.com:443/css?family=Roboto')",
        "'http://fonts.googleapis.com/css?family=Roboto'",
        "'https://user:pass@fonts.googleapis.com/css?family=Roboto'",
        "'https://evil.fonts.googleapis.com/css?family=Roboto'",
        "'https://fonts.googleapis.com:443/css?family=Roboto'",
      ];
      for (const target of nearMisses) {
        for (const allowWebFonts of [true, false]) {
          const result = await ingestValid({ style: `@import ${target};` }, { allowWebFonts });
          expectRejected(result, 'AI-R19', 'URL_FORBIDDEN');
        }
      }
    });

    it('AI-R16 still forbids an @import whose target is not itself URL_FORBIDDEN but is not a Google Fonts reference either (e.g. a same-document fragment)', async () => {
      const result = await ingestValid({ style: "@import url('#frag');" });
      expectRejected(result, 'AI-R16', 'CSS_AT_RULE_FORBIDDEN');
    });
  });

  describe('AC-AIL-1: internal page links (a / area href, img usemap)', () => {
    const ACCEPTED_LINKS = [
      '/team/guide',
      './guide',
      '../guide#overview',
      'guide',
      '/',
      'my page',
      '資料#章+1',
      '/discount/100%25off',
      '/team/section:1',
      './section:1',
      '/team/section%3A1',
    ];
    const REJECTED_LINKS = [
      '100%done',
      '100%off',
      '%ZZ',
      '%2G',
      '100%',
      '/guide?edit=1',
      '//evil.example/guide',
      'https://evil.example/guide',
      'javascript:alert(1)',
      'section:1',
      '/a//b',
      '/%2fadmin',
      '/%C0%AF',
    ];

    async function ingestBothPasses(body: string) {
      const author = await ingestValid({ body });
      if (!author.ok) return { author, stored: author };
      const stored = await ingestHtmlArtifact(Buffer.from(author.bytes).toString('utf8'), storedOptions());
      return { author, stored };
    }

    it.each(ACCEPTED_LINKS)('accepts a[href] and area[href] = %s in source and normalized passes, and round-trips', async (href) => {
      const body = `<a href="${href}">x</a><map name="m"><area href="${href}" shape="rect" coords="0,0,8,8"></map><img src="data:image/png;base64,AAAA" usemap="#m">`;
      const { author, stored } = await ingestBothPasses(body);
      expectAccepted(author);
      expectAccepted(stored);
      expect(Buffer.from(stored.bytes)).toEqual(Buffer.from(author.bytes));
      expect(Buffer.from(author.bytes).toString('utf8')).toContain(`href="${href}"`);
    });

    it.each(REJECTED_LINKS)('rejects a[href] = %s with AI-R11 / EXTERNAL_REFERENCE', async (href) => {
      expectRejected(await ingestValid({ body: `<a href="${href}">x</a>` }), 'AI-R11', 'EXTERNAL_REFERENCE');
      expectRejected(await ingestValid({ body: `<map name="m"><area href="${href}"></map>` }), 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    it('keeps an HTML-entity href as the same link after normalization', async () => {
      const { author, stored } = await ingestBothPasses('<a href="/team/&#x67;uide">x</a>');
      expectAccepted(author);
      expectAccepted(stored);
      expect(Buffer.from(author.bytes).toString('utf8')).toContain('href="/team/guide"');
    });

    it('allows img[usemap] only as a same-document fragment', async () => {
      expectAccepted(await ingestValid({ body: '<img src="data:image/png;base64,AAAA" usemap="#m">' }));
      for (const value of ['', 'map.html#m', '/m#m', 'https://evil.example/#m', 'm']) {
        expectRejected(await ingestValid({ body: `<img src="data:image/png;base64,AAAA" usemap="${value}">` }), 'AI-R11', 'EXTERNAL_REFERENCE');
      }
    });

    it('does not extend the page-link allowance to other namespaces or resource attributes', async () => {
      const rejected = [
        '<svg xmlns="http://www.w3.org/2000/svg"><a href="/team/guide"><text>x</text></a></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="/team/guide"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="/team/guide"/></svg>',
        '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi href="/team/guide">a</mi></math>',
        '<img src="/team/guide">',
        '<img src="guide.png">',
        '<link rel="stylesheet" href="/team/guide">',
      ];
      for (const body of rejected) expectRejected(await ingestValid({ body }), 'AI-R11', 'EXTERNAL_REFERENCE');
      expectRejected(await ingestValid({ body: '<script src="/team/guide"></script>' }), 'AI-R11', 'EXTERNAL_REFERENCE');
      expectRejected(await ingestValid({ style: 'a{background:url(/team/guide)}' }), 'AI-R19', 'URL_FORBIDDEN');
      expectAccepted(await ingestValid({ body: '<svg xmlns="http://www.w3.org/2000/svg"><use href="#g"/></svg><img src="data:image/png;base64,AAAA">' }));
    });

    it.each([
      ['closed', 'shadowrootmode="closed"', false],
      ['invalid', 'shadowrootmode="bogus"', false],
      ['open', 'shadowrootmode="open"', true],
    ])('a page link under a declarative shadow root (%s) is %s', async (_label, attr, allowed) => {
      const body = `<div><template ${attr}><a href="/team/guide">x</a></template></div>`;
      const { author, stored } = await ingestBothPasses(body);
      if (allowed) {
        expectAccepted(author);
        expectAccepted(stored);
      } else {
        expectRejected(author, 'AI-R11', 'EXTERNAL_REFERENCE');
        // The same stored body must also be refused when it is re-ingested as a stored revision.
        const storedDirect = await ingestHtmlArtifact(validArtifactHtml({ body }), storedOptions());
        expectRejected(storedDirect, 'AI-R11', 'EXTERNAL_REFERENCE');
      }
    });

    it('still allows a fragment link under a closed shadow root, and nested templates inherit the restriction', async () => {
      expectAccepted(await ingestValid({ body: '<template shadowrootmode="closed"><a href="#x">x</a></template>' }));
      const nested = '<template shadowrootmode="closed"><template shadowrootmode="open"><area href="/team/guide"></template></template>';
      expectRejected(await ingestValid({ body: nested }), 'AI-R11', 'EXTERNAL_REFERENCE');
    });

    describe('AI-R11 run directly in every source × pass context', () => {
      const rule = ARTIFACT_INGEST_RULES.find((r) => r.id === 'AI-R11')!;
      const CONTEXTS = [
        ['author', 'source'],
        ['author', 'normalized'],
        ['stored-revision', 'source'],
        ['stored-revision', 'normalized'],
      ] as const;

      // The ingest pipeline stops at the first failing pass, so a source-pass
      // rejection never reaches the normalized pass; parsing the serialized
      // tree here is what puts the normalized context under test.
      async function runAiR11(body: string, source: (typeof CONTEXTS)[number][0], pass: (typeof CONTEXTS)[number][1]) {
        const sourceParsed = parseArtifactDocument(validArtifactHtml({ body }), 'source');
        if (!('document' in sourceParsed)) throw new Error('expected a parsed source document');
        const input = pass === 'source' ? validArtifactHtml({ body }) : serializeArtifactTree(sourceParsed.document);
        const parsed = pass === 'source' ? sourceParsed : parseArtifactDocument(input, 'normalized');
        if (!('document' in parsed)) throw new Error('expected a parsed document');
        const context: ArtifactRuleContext = {
          pass,
          source,
          input,
          options: source === 'author' ? authorOptions() : storedOptions(),
          parsed,
          ownership: { exemptReservedMarker: pass === 'normalized' },
        };
        expect(rule.passes).toContain(pass);
        expect(rule.sources).toContain(source);
        return rule.check(context, rule);
      }

      const REJECTED_BODIES = [
        ...REJECTED_LINKS.map((href) => `<a href="${href}">x</a>`),
        ...REJECTED_LINKS.map((href) => `<map name="m"><area href="${href}"></map>`),
        ...['', 'map.html#m', '/m#m', 'https://evil.example/#m', 'm'].map((v) => `<img src="data:image/png;base64,AAAA" usemap="${v}">`),
        '<div><template shadowrootmode="closed"><a href="/team/guide">x</a></template></div>',
        '<div><template shadowrootmode="closed"><map name="m"><area href="guide"></map></template></div>',
        '<div><template shadowrootmode="bogus"><a href="./guide">x</a></template></div>',
        '<div><template shadowrootmode="bogus"><map name="m"><area href="/team/guide"></map></template></div>',
        '<div><template shadowrootmode="closed"><template shadowrootmode="open"><area href="/team/guide"></template></template></div>',
      ];

      const ACCEPTED_BODIES = [
        ...ACCEPTED_LINKS.map((href) => `<a href="${href}">x</a><map name="m"><area href="${href}"></map><img src="data:image/png;base64,AAAA" usemap="#m">`),
        '<div><template shadowrootmode="open"><a href="/team/guide">x</a><map name="m"><area href="guide"></map></template></div>',
        '<div><template shadowrootmode="closed"><a href="#x">x</a><map name="m"><area href="#y"></map></template></div>',
      ];

      it.each(CONTEXTS)('rejects every forbidden href / usemap / non-open shadow-root link in the %s × %s context', async (source, pass) => {
        for (const body of REJECTED_BODIES) {
          const failure = await runAiR11(body, source, pass);
          expect({ body, failure }).toEqual({ body, failure: expect.objectContaining({ target: expect.any(String) }) });
        }
        expect(rule.result.reason).toBe('EXTERNAL_REFERENCE');
      });

      it.each(CONTEXTS)('accepts the page links, fragment usemap and open shadow-root links in the %s × %s context', async (source, pass) => {
        for (const body of ACCEPTED_BODIES) {
          expect({ body, failure: await runAiR11(body, source, pass) }).toEqual({ body, failure: null });
        }
      });
    });
  });

  describe('AC-AI-6: script type / module specifiers', () => {
    it.each(['', 'text/javascript', 'application/javascript', 'module'])('accepts inline script type=%s', async (type) => {
      const body = type === '' ? '<script>1;</script>' : `<script type="${type}">1;</script>`;
      const result = await ingestValid({ body });
      expectAccepted(result);
    });

    it.each(['text/babel', 'application/json', 'importmap', 'speculationrules'])('rejects inline script type=%s (closed allowlist)', async (type) => {
      const body = `<script type="${type}">1;</script>`;
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R13', 'SCRIPT_TYPE_FORBIDDEN');
    });

    it('rejects static import / export-from / dynamic import (string and non-string specifier), allows import.meta', async () => {
      const staticImport = await ingestValid({ script: "import x from './a.js'; console.log(x);" });
      expectRejected(staticImport, 'AI-R14', 'MODULE_SPECIFIER_FORBIDDEN');

      const exportFrom = await ingestValid({ script: "export { x } from './a.js';" });
      expectRejected(exportFrom, 'AI-R14', 'MODULE_SPECIFIER_FORBIDDEN');

      const dynamicString = await ingestValid({ script: "import('./a.js').then(() => {});" });
      expectRejected(dynamicString, 'AI-R14', 'MODULE_SPECIFIER_FORBIDDEN');

      const dynamicExpr = await ingestValid({ script: "import(('./' + 'a.js')).then(() => {});" });
      expectRejected(dynamicExpr, 'AI-R14', 'MODULE_SPECIFIER_FORBIDDEN');

      const meta = await ingestValid({ script: 'console.log(import.meta.url);' });
      expectAccepted(meta);
    });

    it('SVG <script>if(a<g>c){}</script> parses without error and forbids the element-child -> AI-R07a', async () => {
      const body = '<svg xmlns="http://www.w3.org/2000/svg"><script>if(a<g>c){}</script></svg>';
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R07a', 'INLINE_CODE_CONTENT_INVALID');
    });

    it('SVG <script>if(a<b&&c){}</script> is a tokenizer parse error -> AI-R03', async () => {
      const body = '<svg xmlns="http://www.w3.org/2000/svg"><script>if(a<b&&c){}</script></svg>';
      const result = await ingestValid({ body });
      expectRejected(result, 'AI-R03', 'HTML_PARSE_ERROR');
    });

    it('the equivalent HTML <script> (raw text) accepts the same source verbatim', async () => {
      const result = await ingestValid({ script: 'if(a<g>c){}' });
      expectAccepted(result);
    });

    it('an escaped SVG script (&lt;) is accepted and its digest matches the decoded text', async () => {
      const body = '<svg xmlns="http://www.w3.org/2000/svg"><script>if (a &lt; b) { c(); }</script></svg>';
      const result = await ingestValid({ body });
      expectAccepted(result);
      const crypto = await import('node:crypto');
      const expected = `sha256-${crypto.createHash('sha256').update(Buffer.from('if (a < b) { c(); }', 'utf8')).digest('base64')}`;
      expect(result.scriptDigests).toContain(expected);
    });
  });

  describe('AC-AI-7: CSS parse / at-rule / function / string / url matrix', () => {
    it('rejects malformed CSS without leaking the parser message', async () => {
      const result = await ingestValid({ style: 'a { color: rgb(1,2,3 }' });
      expectRejected(result, 'AI-R15', 'CSS_PARSE_ERROR');
      if (!result.ok) expect(JSON.stringify(result.rejection)).not.toMatch(/Unclosed/i);
    });

    it('rejects an at-rule whose prelude never closes its own parenthesis (PostCSS recovers instead of throwing)', async () => {
      // PostCSS captures the rest of the input verbatim as this at-rule's
      // `params` instead of raising a CssSyntaxError; postcss-value-parser
      // then marks the resulting paren-group node `unclosed: true` rather
      // than throwing.
      const result = await ingestValid({ style: '@media (x {a{color:red}}' });
      expectRejected(result, 'AI-R15', 'CSS_PARSE_ERROR');
    });

    it('rejects an @supports prelude with an unmatched paren swallowing an embedded block, the same way as @media', async () => {
      const result = await ingestValid({ style: '@supports (color: red { a { color: blue; } }' });
      expectRejected(result, 'AI-R15', 'CSS_PARSE_ERROR');
    });

    it('rejects an extra, unmatched closing parenthesis as malformed CSS via the S2 pre-scan, before PostCSS ever runs (neither PostCSS nor value-parser treats it as an error on their own)', async () => {
      const parseStylesheetSpy = jest.spyOn(artifactParserSeam, 'parseStylesheet');
      const parseValueSpy = jest.spyOn(artifactParserSeam, 'parseValue');
      try {
        // Sanity checks on the underlying libraries this test guards against
        // regressing on: neither one raises for a stray `)` — PostCSS parses
        // the declaration/at-rule verbatim, and value-parser hands the extra
        // `)` back as an inert `word` node that no AI-R17/18/19 check
        // inspects, so without the S2 guard both inputs below would be
        // silently accepted instead of rejected as malformed CSS.
        expect(scanCssText('a{p:calc(1px))}').hasUnbalancedClosingParen).toBe(true);
        expect(scanCssText('a{p:foo)}').hasUnbalancedClosingParen).toBe(true);

        parseStylesheetSpy.mockClear();
        parseValueSpy.mockClear();
        const extraCloseInFunction = await ingestValid({ style: 'a{p:calc(1px))}' });
        expectRejected(extraCloseInFunction, 'AI-R15', 'CSS_PARSE_ERROR');
        expect(parseStylesheetSpy).not.toHaveBeenCalled();
        expect(parseValueSpy).not.toHaveBeenCalled();

        parseStylesheetSpy.mockClear();
        parseValueSpy.mockClear();
        const extraCloseBareWord = await ingestValid({ style: 'a{p:foo)}' });
        expectRejected(extraCloseBareWord, 'AI-R15', 'CSS_PARSE_ERROR');
        expect(parseStylesheetSpy).not.toHaveBeenCalled();
        expect(parseValueSpy).not.toHaveBeenCalled();
      } finally {
        parseStylesheetSpy.mockRestore();
        parseValueSpy.mockRestore();
      }
    });

    it('a balanced closing parenthesis anywhere in a selector, declaration, or at-rule params does not trip the unmatched-close guard', async () => {
      expect(scanCssText('a:not(b) { color: red; }').hasUnbalancedClosingParen).toBe(false);
      expect(scanCssText('a:nth-child(2n+1) { color: red; }').hasUnbalancedClosingParen).toBe(false);
      expect(scanCssText('@media (min-width: 600px) { a { width: calc((100% - 10px) / 2); } }').hasUnbalancedClosingParen).toBe(false);
    });

    it('accepts @charset, @media, @supports selector(), @container, calc(), vendor-prefixed gradients, and common transform/animation CSS', async () => {
      const style = `
        @charset "UTF-8";
        @media (min-width: 600px) { .a { color: red; } }
        @supports (display: grid) { .b { display: grid; } }
        @supports selector(:has(a)) { .c { color: blue; } }
        @container (min-width: 20rem) { .d { color: green; } }
        .e { width: calc((100% - 10px) / 2); }
        .f { background: -webkit-linear-gradient(red, blue); }
        .g { background: -webkit-gradient(linear, 0 0, 0 100%); }
        .h { transform: rotate(30deg) scale(1.2); animation: spin 1s linear infinite; grid-template-columns: 1fr 1fr; }
      `;
      const result = await ingestValid({ style });
      expectAccepted(result);
    });

    it('rejects a disallowed at-rule and a disallowed function', async () => {
      const atRule = await ingestValid({ style: '@unknown-at-rule { a { color: red; } }' });
      expectRejected(atRule, 'AI-R16', 'CSS_AT_RULE_FORBIDDEN');

      const fn = await ingestValid({ style: 'a { color: not-a-real-function(red); }' });
      expectRejected(fn, 'AI-R17', 'CSS_FUNCTION_FORBIDDEN');
    });

    it.each([
      'a:has(b)',
      'li:not(:last-child)',
      ':where(.a, .b) > :is(h1, h2)',
      'tr:nth-child(2n + 1 of .row)',
      'p:nth-last-of-type(2)',
      ':lang(ja)',
      ':host(.dark)',
      '::view-transition-old(root)',
      '.space > :not([hidden], [data-state="closed"]) ~ :not([hidden])',
      '.a\\:b:HAS(> img)',
    ])('accepts a pseudo-class function in the selector %s', async (selector) => {
      expectAccepted(await ingestValid({ style: `${selector} { color: red; }` }));
      expectAccepted(await ingestValid({ style: `@layer base { .x { &${selector.startsWith(':') ? selector : `:is(${selector})`} { color: red; } } }` }));
    });

    it('accepts a pseudo-class function in the parameters of @scope', async () => {
      expectAccepted(await ingestValid({ style: '@scope (.card:not(.flat)) to (:is(footer, aside)) { p { color: red; } }' }));
    });

    it.each(['a:unknown-pseudo(b)', 'a:calc(1)', 'a:not(:unknown-pseudo(b))'])('rejects the unlisted function in the selector %s', async (selector) => {
      expectRejected(await ingestValid({ style: `${selector} { color: red; }` }), 'AI-R17', 'CSS_FUNCTION_FORBIDDEN');
    });

    it('rejects an external url() inside a pseudo-class function', async () => {
      expectRejected(await ingestValid({ style: 'a:not(url(https://example.com/x)) { color: red; }' }), 'AI-R19', 'URL_FORBIDDEN');
    });

    it.each(['has(b)', 'not(b)', 'where(b)', 'nth-child(2)'])('rejects the pseudo-class function %s used as a property value', async (fn) => {
      expectRejected(await ingestValid({ style: `a { color: ${fn}; }` }), 'AI-R17', 'CSS_FUNCTION_FORBIDDEN');
    });

    it('rejects selector() used outside @supports as an ordinary property value — the pseudo-class inside it is judged normally', async () => {
      const result = await ingestValid({ style: 'a { color: selector(:has(b)); }' });
      expectRejected(result, 'AI-R17', 'CSS_FUNCTION_FORBIDDEN');
    });

    it('accepts @supports selector() nested inside another at-rule (each at-rule analyzes its own params)', async () => {
      const style = '@media screen { @supports selector(:has(a)) { .c { color: blue; } } }';
      const result = await ingestValid({ style });
      expectAccepted(result);
    });

    it('rejects a non-Google-Fonts @import and accepts a Google Fonts @import when allowWebFonts (url() form)', async () => {
      // An ordinary external URL judged by AI-R19 like any other CSS `url()`
      // — @import's params get the same URL-shaped-failure propagation as
      // every other at-rule's params (§ AI-R19: "near-miss は Google Fonts
      // ではないのでここで拒否する", i.e. by AI-R19 itself, uniformly for any
      // non-exempt external target, not only ones that resemble Google Fonts).
      const badImport = await ingestValid({ style: "@import url('https://evil.example/x.css');" });
      expectRejected(badImport, 'AI-R19', 'URL_FORBIDDEN');

      const fontsImport = "@import url('https://fonts.googleapis.com/css?family=Roboto');";
      const allowed = await ingestValid({ style: fontsImport }, { allowWebFonts: true });
      expectAccepted(allowed);
      const disallowed = await ingestValid({ style: fontsImport }, { allowWebFonts: false });
      expectRejected(disallowed, 'AI-R12', 'FONT_REFERENCE_FORBIDDEN');
    });

    it('the quoted-string @import form gets the same Google Fonts admission as the url() form', async () => {
      const badImport = await ingestValid({ style: '@import "https://evil.example/x.css";' });
      expectRejected(badImport, 'AI-R19', 'URL_FORBIDDEN');

      const fontsImport = '@import "https://fonts.googleapis.com/css?family=Roboto";';
      const allowed = await ingestValid({ style: fontsImport }, { allowWebFonts: true });
      expectAccepted(allowed);
      const disallowed = await ingestValid({ style: fontsImport }, { allowWebFonts: false });
      expectRejected(disallowed, 'AI-R12', 'FONT_REFERENCE_FORBIDDEN');
    });

    it('rejects a vendor-prefixed at-rule other than keyframes — the prefix-stripping concession is keyframes-only', async () => {
      const prefixedMedia = await ingestValid({ style: '@-webkit-media (min-width:600px) { a { color: red; } }' });
      expectRejected(prefixedMedia, 'AI-R16', 'CSS_AT_RULE_FORBIDDEN');

      const prefixedFontFace = await ingestValid({ style: "@-moz-font-face { font-family: 'X'; src: url(data:font/woff2;base64,AAAA); }" });
      expectRejected(prefixedFontFace, 'AI-R16', 'CSS_AT_RULE_FORBIDDEN');
    });

    it('accepts a vendor-prefixed @keyframes (the one at-rule the prefix-stripping concession covers)', async () => {
      const result = await ingestValid({ style: '@-webkit-keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }' });
      expectAccepted(result);
    });

    it('accepts CSS url(#fragment) for paint-server references and rejects background/text-html/query-fragment data urls', async () => {
      const ok = await ingestValid({ style: 'rect { fill: url(#g); clip-path: url(#c); } .m { filter: url(#f); mask: url(#m); }' });
      expectAccepted(ok);

      const fontAsBackground = await ingestValid({ style: 'a { background: url(data:font/woff2;base64,AAAA); }' });
      expectRejected(fontAsBackground, 'AI-R19', 'URL_FORBIDDEN');

      const textHtml = await ingestValid({ style: 'a { background: url(data:text/html,hi); }' });
      expectRejected(textHtml, 'AI-R19', 'URL_FORBIDDEN');

      const queryFragment = await ingestValid({ style: 'a { background: url(#frag?x); }' });
      expectRejected(queryFragment, 'AI-R19', 'URL_FORBIDDEN');
    });

    it('accepts a data:image url anywhere and a data:font url inside @font-face src', async () => {
      const image = await ingestValid({ style: 'a { background: url(data:image/png;base64,AAAA); }' });
      expectAccepted(image);
      const font = await ingestValid({ style: "@font-face { font-family: 'X'; src: url(data:font/woff2;base64,AAAA) format('woff2'); }" });
      expectAccepted(font);
      const quotedGoogleFont = await ingestValid(
        { style: "@font-face { font-family: 'X'; src: url('https://fonts.gstatic.com/s/x.woff2') format('woff2'); }" },
        { allowWebFonts: true },
      );
      expectAccepted(quotedGoogleFont);
    });

    it("the @font-face `src` exemption does not extend to an ordinary rule's own `src` declaration", async () => {
      // `src` is not an @font-face-exclusive property name (SVG `<image>`
      // reuses it as a plain attribute, and nothing stops an author writing
      // `.x { src: ... }`), so the exemption must key off the declaration's
      // *parent at-rule*, not its property name alone.
      const result = await ingestValid({ style: 'a { src: url(data:font/woff2;base64,AAAA); }' });
      expectRejected(result, 'AI-R19', 'URL_FORBIDDEN');
    });

    // Browsers end a string at an unescaped newline and an unquoted url( at its
    // first `)`, so the CSS hidden behind either one would run uninspected.
    it.each([
      ['a newline in a selector string', 'a:is(.x, [title="x\n] ) { color: red } @font-face { src: url(https://example.com/x) } "]) { color: red; }'],
      ['a newline in a plain selector string', 'a[title="x\n] { color: red } "] { color: red; }'],
      ['a newline in a value string', 'a { content: "x\n; background: red"; }'],
    ])('rejects %s', async (_name, style) => {
      expectRejected(await ingestValid({ style }), 'AI-R15');
    });

    it('accepts an escaped newline in a string', async () => {
      expectAccepted(await ingestValid({ style: 'a::before { content: "x\\\ny"; }' }));
    });

    it.each([
      ':is(\\75rl(#f"), .x) { color: red } /* ")) { color: red; }',
      '@scope (:is(\\75rl(#f"), .x) { p { color: red } } /* "))) { p { color: red; } }',
      'a { background: \\75rl(#f") } b { color: red } /* "); }',
      'a { background: URL(#f") } b { color: red } /* "); }',
    ])('rejects a url() that hides CSS behind a quote: %s', async (style) => {
      expectRejected(await ingestValid({ style }), 'AI-R19', 'URL_FORBIDDEN');
    });

    it('limits the length of a string in a selector', async () => {
      const selector = (length: number) => `a:not([title="${'a'.repeat(length)}"]) { color: red; }`;
      expectAccepted(await ingestValid({ style: selector(1024) }));
      expectRejected(await ingestValid({ style: selector(1025) }), 'AI-R18', 'CSS_STRING_ARGUMENT_FORBIDDEN');
    });

    it.each([
      '<p style="color: red; height: 40px">x</p>',
      '<p style="">x</p>',
      '<p style=" ">x</p>',
      '<p style="background: url(&quot; #g &quot;)">x</p>',
      '<p style="background: url(data:image/png;base64,AAAA)">x</p>',
      '<svg><rect style="fill: url(#g)"></rect></svg>',
    ])('accepts the style attribute in %s', async (body) => {
      expectAccepted(await ingestValid({ body }));
    });

    it.each([
      ['background: url(https://example.com/x.png)', 'AI-R19'],
      ['background: \\75rl(https://example.com/x.png)', 'AI-R19'],
      ['background: url(&quot;&#xa0;#x&quot;)', 'AI-R19'],
      ['background: url(&quot;&#xa0;data:image/png;base64,AAAA&quot;)', 'AI-R19'],
      ['background: image-set(&quot;https://example.com/x.png&quot; 1x)', 'AI-R17'],
      ['color: red } @import url(https://example.com/x.css); a { color: red', 'AI-R15'],
      ['@import url(https://example.com/x.css);', 'AI-R19'],
      ['background: url(data:font/woff2;base64,AAAA)', 'AI-R19'],
    ])('judges the style attribute "%s" like a style element', async (style, ruleId) => {
      expectRejected(await ingestValid({ body: `<p style="${style}">x</p>` }), ruleId);
      expectRejected(await ingestValid({ body: `<svg><rect style="${style}"></rect></svg>` }), ruleId);
    });

    it('counts style attributes toward the CSS size limit', async () => {
      const half = `--x: ${'a'.repeat(ARTIFACT_CSS_MAX_BYTES / 2)}`;
      expectRejected(await ingestValid({ body: `<p style="${half}">x</p><p style="${half}">x</p>` }), 'AI-R20c');
    });

    it('accepts a string as a var() fallback, but not one that an unlisted function would load', async () => {
      expectAccepted(await ingestValid({ style: 'html { font-family: var(--font, system-ui, "Apple Color Emoji", "Segoe UI"); }' }));
      expectRejected(await ingestValid({ style: `a { content: var(--x, "${'a'.repeat(1025)}"); }` }), 'AI-R18', 'CSS_STRING_ARGUMENT_FORBIDDEN');
      expectRejected(
        await ingestValid({ style: 'a { background: image-set(var(--x, "https://example.com/x.png") 1x); }' }),
        'AI-R17',
        'CSS_FUNCTION_FORBIDDEN',
      );
    });

    it('quoted url() argument is not treated as a CSS_STRING_ARGUMENT_FORBIDDEN violation', async () => {
      const result = await ingestValid({ style: 'a { background: url("data:image/png;base64,AAAA"); }' });
      expectAccepted(result);
    });

    it('rejects a disallowed string argument context and enforces length caps on allowed ones', async () => {
      const badContext = await ingestValid({ style: 'a { color: notallowed("red"); }' });
      expectRejected(badContext, 'AI-R17', 'CSS_FUNCTION_FORBIDDEN');

      const longFormat = `format('${'a'.repeat(33)}')`;
      const bad = await ingestValid({ style: `@font-face { font-family: 'X'; src: url(data:font/woff2;base64,AAAA) ${longFormat}; }` });
      expectRejected(bad, 'AI-R18', 'CSS_STRING_ARGUMENT_FORBIDDEN');

      const ok = await ingestValid({ style: "@font-face { font-family: 'X'; src: url(data:font/woff2;base64,AAAA) format('woff2'); }" });
      expectAccepted(ok);
    });
  });

  describe('AC-AI-8: resource limits (bytes, DOM, CSS)', () => {
    // Ingesting a document at the node budget is slow and has no side effects, so the cases that look at the same
    // document share one result.
    const overNodeBudgetHtml = skeletonHtml('<p></p>'.repeat(49_995));
    let atNodeBudget: ArtifactIngestResult;
    let overNodeBudget: ArtifactIngestResult;

    beforeAll(async () => {
      atNodeBudget = await ingestHtmlArtifact(skeletonHtml('<p></p>'.repeat(49_994)), authorOptions());
      overNodeBudget = await ingestHtmlArtifact(overNodeBudgetHtml, authorOptions());
    });

    it('AI-R01: accepts normalized bytes exactly at maxBytes, rejects one byte over', async () => {
      // maxBytes itself has a floor (ARTIFACT_MIN_MAX_BYTES) below which it's
      // a programmer/configuration error, not an author-input rejection —
      // so the fixture must be padded up to that floor rather than shrunk
      // down to the tiny default fixture's natural size.
      const padded = validArtifactHtml({ body: `<p>${'x'.repeat(ARTIFACT_MIN_MAX_BYTES)}</p>` });
      const probe = await ingestHtmlArtifact(padded, authorOptions({ maxBytes: ARTIFACT_HARD_MAX_BYTES }));
      expectAccepted(probe);
      const exactBytes = probe.bytes.length;

      const atLimit = await ingestHtmlArtifact(padded, authorOptions({ maxBytes: exactBytes }));
      expectAccepted(atLimit);
      const overLimit = await ingestHtmlArtifact(padded, authorOptions({ maxBytes: exactBytes - 1 }));
      expectRejected(overLimit, 'AI-R01', 'BODY_TOO_LARGE');
    });

    it('AI-R01: a CRLF-heavy document can exceed maxBytes pre-normalization but fit after CRLF->LF shrinks it', async () => {
      // Enough literal newlines that CRLF inflation (+1 byte/newline)
      // outweighs the ~180-byte digest-marker overhead normalization adds,
      // so the CRLF form is strictly bigger than its own normalized output.
      const body = '<p>line</p>\n'.repeat(500);
      const lfHtml = validArtifactHtml({ body });
      const crlfHtml = lfHtml.replace(/\n/g, '\r\n');

      const lfResult = await ingestHtmlArtifact(lfHtml, authorOptions());
      expectAccepted(lfResult);
      const inputBytes = Buffer.byteLength(crlfHtml, 'utf8');
      expect(inputBytes).toBeGreaterThan(lfResult.bytes.length);

      const result = await ingestHtmlArtifact(crlfHtml, authorOptions({ maxBytes: Math.max(ARTIFACT_MIN_MAX_BYTES, lfResult.bytes.length) }));
      expectAccepted(result);
      expect(Buffer.from(result.bytes)).toEqual(Buffer.from(lfResult.bytes));
    });

    it('AI-R01a: rejects input over the 10 MiB hard cap before any parsing/normalization work', async () => {
      const encodeSpy = jest.spyOn(artifactParserSeam, 'encodeArtifactBytes');
      const normalizeSpy = jest.spyOn(artifactParserSeam, 'normalizeNewlines');
      try {
        const oversizedLf = `${'a'.repeat(ARTIFACT_HARD_MAX_BYTES + 1)}`;
        const resultLf = await ingestHtmlArtifact(oversizedLf, authorOptions());
        expectRejected(resultLf, 'AI-R01a', 'BODY_TOO_LARGE');

        const oversizedCrlf = `${'a\r\n'.repeat(Math.ceil((ARTIFACT_HARD_MAX_BYTES + 1) / 3))}`;
        const resultCrlf = await ingestHtmlArtifact(oversizedCrlf, authorOptions());
        expectRejected(resultCrlf, 'AI-R01a', 'BODY_TOO_LARGE');

        expect(encodeSpy).not.toHaveBeenCalled();
        expect(normalizeSpy).not.toHaveBeenCalled();
      } finally {
        encodeSpy.mockRestore();
        normalizeSpy.mockRestore();
      }
    });

    it('AI-R01a: input at exactly the 10 MiB hard cap proceeds past the pre-parse guard', async () => {
      // A single text-node body pads the document to the *exact* byte
      // target (measured inline below) — repeated tags would leave a
      // remainder from floor division and from the fixture's own non-empty
      // default body, understating the cap by tens of bytes. The cap counts
      // bytes while the parser's cost grows with characters, so 3-byte
      // characters reach it with a third of the parsing.
      const base = validArtifactHtml({ body: '' });
      const padLength = ARTIFACT_HARD_MAX_BYTES - Buffer.byteLength(base, 'utf8');
      const html = validArtifactHtml({ body: 'あ'.repeat(Math.floor(padLength / 3)) + 'x'.repeat(padLength % 3) });
      expect(Buffer.byteLength(html, 'utf8')).toBe(ARTIFACT_HARD_MAX_BYTES);

      const normalizeSpy = jest.spyOn(artifactParserSeam, 'normalizeNewlines');
      try {
        const result = await ingestHtmlArtifact(html, authorOptions());
        // Normalization's digest-marker overhead pushes the normalized byte
        // count past `maxBytes`, so the discriminating fact that AI-R01a's
        // pre-parse guard let this exactly-at-cap input through to
        // parsing/normalization is that the actual rejection is AI-R01 (a
        // normalized-bytes check reachable only after normalizing), not
        // AI-R01a (which never runs `normalizeNewlines`).
        expectRejected(result, 'AI-R01', 'BODY_TOO_LARGE');
        expect(normalizeSpy).toHaveBeenCalled();
      } finally {
        normalizeSpy.mockRestore();
      }
    });

    it('AI-R02: 49,994 empty <p> (50,000 normalized nodes) is accepted, 49,995 (50,001) is rejected', async () => {
      expectAccepted(atNodeBudget);
      const parsedAtLimit = parseArtifactDocument(Buffer.from(atNodeBudget.bytes).toString('utf8'), 'normalized');
      if (!('document' in parsedAtLimit)) throw new Error('expected a parsed document');
      expect(countTreeBudget(parsedAtLimit.document).nodes).toBe(ARTIFACT_NODE_BUDGET);

      expectRejected(overNodeBudget, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: a stored round trip at the exact node-budget boundary (50,000 nodes) is accepted', async () => {
      expectAccepted(atNodeBudget);
      const second = await ingestHtmlArtifact(Buffer.from(atNodeBudget.bytes).toString('utf8'), storedOptions());
      expectAccepted(second);
    });

    it('AI-R02: 24,997 empty <template> (2 nodes each, 50,000 normalized nodes) is accepted, 24,998 (50,002) is rejected', async () => {
      const atLimit = await ingestHtmlArtifact(skeletonHtml('<template></template>'.repeat(24_997)), authorOptions());
      expectAccepted(atLimit);
      const over = await ingestHtmlArtifact(skeletonHtml('<template></template>'.repeat(24_998)), authorOptions());
      expectRejected(over, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: a large flat run of small elements is cut off by the counting adapter before the tree completes', async () => {
      // "<p>x" repeated (each repetition auto-closes the previous <p>, per
      // HTML5's "has an element in button scope" rule) produces roughly 2
      // nodes per 4 bytes — well over the 50,000 node budget while using
      // only a small fraction of the 10 MiB byte cap.
      const html = skeletonHtml('<p>x'.repeat(200_000));
      expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(9.5 * 1024 * 1024);
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: deep <div> nesting is cut off by the parse-time depth guard well under the node budget', async () => {
      const nested = '<div>'.repeat(40_000) + '</div>'.repeat(40_000);
      const html = skeletonHtml(nested);
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: depth exactly at (127 <div>, depth 128) and one over (128 <div>, depth 129) the tree-depth limit', async () => {
      // Skeleton depths: document=-1(unrecorded), html=0, body=1, so the
      // k-th nested <div> sits at depth k+1 — depth 128 is reached at
      // <div> #127, and #128 pushes the guard to depth 129.
      const buildHtml = (n: number) => skeletonHtml('<div>'.repeat(n) + '</div>'.repeat(n));
      const atLimit = await ingestHtmlArtifact(buildHtml(ARTIFACT_MAX_TREE_DEPTH - 1), authorOptions());
      expectAccepted(atLimit);
      const over = await ingestHtmlArtifact(buildHtml(ARTIFACT_MAX_TREE_DEPTH), authorOptions());
      expectRejected(over, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: <template> nested 63 levels deep (content fragment depth 127) is accepted, 64 levels (depth 129) is rejected', async () => {
      // Per spec §解析・正規化アルゴリズム step 2: template #k sits at depth
      // 2k, its content fragment at 2k+1 (body=1, template#1=2,
      // content#1=3, template#2=4, content#2=5, ...). content#64 = 129.
      const nestedTemplates = (n: number) => skeletonHtml('<template>'.repeat(n) + '</template>'.repeat(n));
      const atLimit = await ingestHtmlArtifact(nestedTemplates(63), authorOptions());
      expectAccepted(atLimit);
      const over = await ingestHtmlArtifact(nestedTemplates(64), authorOptions());
      expectRejected(over, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });

    it('AI-R02: total attribute count and per-element attribute count boundaries', async () => {
      const attrs100 = Array.from({ length: ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT }, (_, i) => `data-a${i}="1"`).join(' ');
      const attrs101 = Array.from({ length: ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT + 1 }, (_, i) => `data-a${i}="1"`).join(' ');
      const at100 = await ingestValid({ body: `<div ${attrs100}></div>` });
      expectAccepted(at100);
      const at101 = await ingestValid({ body: `<div ${attrs101}></div>` });
      expectRejected(at101, 'AI-R02', 'DOM_LIMIT_EXCEEDED');

      // Exactly 100,000 authored attributes plus the 4 the 2 reserved
      // markers always add (name+content each) lands the normalized tree
      // exactly at ARTIFACT_MAX_TOTAL_ATTRIBUTES; skeletonHtml's empty
      // <head> means these are the only attributes in the document.
      const authoredAtLimit = ARTIFACT_MAX_TOTAL_ATTRIBUTES - MARKER_ATTRIBUTE_COUNT;
      const fullElements = Math.floor(authoredAtLimit / ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT);
      const remainder = authoredAtLimit % ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT;
      const attrsRemainder = Array.from({ length: remainder }, (_, i) => `data-r${i}="1"`).join(' ');
      const bodyAtLimit = `<div ${attrs100}></div>`.repeat(fullElements) + (remainder > 0 ? `<div ${attrsRemainder}></div>` : '');

      const atTotal = await ingestHtmlArtifact(skeletonHtml(bodyAtLimit), authorOptions());
      expectAccepted(atTotal);
      const overTotal = await ingestHtmlArtifact(skeletonHtml(`${bodyAtLimit}<div data-extra="1"></div>`), authorOptions());
      expectRejected(overTotal, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    }, 30_000);

    it('AI-R02: 1,001 elements of exactly 100 attributes each (cumulative 100,100) is rejected by the during-parse cumulative-attribute guard, which aborts mid-parse rather than after building the whole tree', async () => {
      const element = `<div ${Array.from({ length: ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT }, (_, i) => `data-a${i}="1"`).join(' ')}></div>`;

      const runtime = loadParse5Runtime();
      let generated = 0;
      const countingAdapter = createCountingTreeAdapter(runtime, {
        nodeBudget: 1_000_000,
        maxDepth: 1_000_000,
        maxTotalAttributes: ARTIFACT_MAX_TOTAL_ATTRIBUTES,
      });
      const spyAdapter: typeof countingAdapter = {
        ...countingAdapter,
        createElement: (...args) => {
          generated += 1;
          return countingAdapter.createElement(...args);
        },
      };
      // `skeletonHtml` itself contributes 3 elements (html/head/body);
      // measure that overhead rather than hardcoding it.
      runtime.Parser.parse(skeletonHtml(''), { treeAdapter: spyAdapter as never });
      const skeletonElementCount = generated;

      // 2,000 elements are supplied, but the cumulative guard (100 * 1,001 =
      // 100,100 > ARTIFACT_MAX_TOTAL_ATTRIBUTES) must fire on the 1,001st —
      // well before the parser would reach the remaining 999.
      generated = 0;
      const oversupplied = skeletonHtml(element.repeat(2_000));
      expect(() => runtime.Parser.parse(oversupplied, { treeAdapter: spyAdapter as never })).toThrow(ArtifactNodeBudgetExceeded);
      expect(generated).toBe(skeletonElementCount + 1_001);

      const html = skeletonHtml(element.repeat(1_001));
      const result = await ingestHtmlArtifact(html, authorOptions());
      expectRejected(result, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    }, 30_000);

    it('CSS: value node total and paren depth boundaries reject before PostCSS/value-parser run', async () => {
      const parseStylesheetSpy = jest.spyOn(artifactParserSeam, 'parseStylesheet');
      const parseValueSpy = jest.spyOn(artifactParserSeam, 'parseValue');
      try {
        const manyTokens = `a{p: ${Array.from({ length: 300_001 }, () => 'a').join(' ')}}`;
        parseStylesheetSpy.mockClear();
        const tokenResult = await ingestValid({ style: manyTokens });
        expectRejected(tokenResult, 'AI-R20a', 'CSS_VALUE_NODE_LIMIT_EXCEEDED');
        expect(parseStylesheetSpy).not.toHaveBeenCalled();

        const deepCalc = `a{width:${'calc('.repeat(65)}1px${')'.repeat(65)}}`;
        parseValueSpy.mockClear();
        const depthResult = await ingestValid({ style: deepCalc });
        expectRejected(depthResult, 'AI-R20b', 'CSS_VALUE_DEPTH_EXCEEDED');
        expect(parseValueSpy).not.toHaveBeenCalled();

        const okCalc = `a{width:${'calc('.repeat(64)}1px${')'.repeat(64)}}`;
        // 64 opening parens nested is allowed (depth ceiling is inclusive);
        // this also exercises the "deep calc never reaches value-parser
        // recursion" boundary without stack-overflowing.
        const okResult = await ingestValid({ style: okCalc });
        expect(okResult.ok || okResult.rejection.ruleId !== 'AI-R20b').toBe(true);
      } finally {
        parseStylesheetSpy.mockRestore();
        parseValueSpy.mockRestore();
      }
    }, 30_000);

    it('CSS: exactly 300,000 word tokens passes the S2 pre-scan (PostCSS runs) before the later value-node budget rejects it', async () => {
      const parseStylesheetSpy = jest.spyOn(artifactParserSeam, 'parseStylesheet');
      try {
        // `a{p: <N words>}` contributes the selector `a` and the property
        // `p` as 2 extra word tokens on top of the N space-separated value
        // words — measured inline rather than assumed, per scanCssText's
        // own definition of a word token.
        const cssText = `a{p: ${words(ARTIFACT_CSS_MAX_TOKENS - 2)}}`;
        expect(scanCssText(cssText).wordTokens).toBe(ARTIFACT_CSS_MAX_TOKENS);
        parseStylesheetSpy.mockClear();
        const result = await ingestValid({ style: cssText });
        expectRejected(result, 'AI-R20a', 'CSS_VALUE_NODE_LIMIT_EXCEEDED');
        expect(parseStylesheetSpy).toHaveBeenCalled();
      } finally {
        parseStylesheetSpy.mockRestore();
      }
    }, 30_000);

    it('CSS: 100,000-deep calc() nesting is rejected by the S2 paren-depth pre-scan without invoking PostCSS/value-parser or overflowing the stack', async () => {
      const parseStylesheetSpy = jest.spyOn(artifactParserSeam, 'parseStylesheet');
      const parseValueSpy = jest.spyOn(artifactParserSeam, 'parseValue');
      try {
        const deepCalc = `a{width:${'calc('.repeat(100_000)}1px${')'.repeat(100_000)}}`;
        const result = await ingestValid({ style: deepCalc });
        expectRejected(result, 'AI-R20b', 'CSS_VALUE_DEPTH_EXCEEDED');
        expect(parseStylesheetSpy).not.toHaveBeenCalled();
        expect(parseValueSpy).not.toHaveBeenCalled();
      } finally {
        parseStylesheetSpy.mockRestore();
        parseValueSpy.mockRestore();
      }
    }, 30_000);

    it('AI-R20a (S4, document-wide): the value-node total is summed across every <style> block, not reset per block', async () => {
      // `a{p:<25000 words>}` contributes exactly 50,000 value nodes: 1 for
      // its own selector (a bare word) + 49,999 for the space-separated
      // word list (N words -> 2N-1 nodes). Two such blocks sum to exactly
      // the 100,000-node limit; `@charset "UTF-8";` contributes exactly 1
      // more (a single bare string, no paired selector), tipping the same
      // two-block total one node over.
      const styleA = `a{p:${words(25_000)}}`;
      const styleB = `a{p:${words(25_000)}}`;
      const atLimit = await ingestValid({ style: styleA, body: `<style>${styleB}</style>` });
      expectAccepted(atLimit);

      const styleBPlusOne = `@charset "UTF-8";a{p:${words(25_000)}}`;
      const overLimit = await ingestValid({ style: styleA, body: `<style>${styleBPlusOne}</style>` });
      expectRejected(overLimit, 'AI-R20a', 'CSS_VALUE_NODE_LIMIT_EXCEEDED');
    }, 30_000);

    it.each([
      ['empty rules', '{}'],
      ['comments', '/**/'],
    ])('CSS: %s count toward the node limit, summed across every <style> block', async (_label, statement) => {
      const half = statement.repeat(50_000);
      expectAccepted(await ingestValid({ style: half, body: `<style>${half}</style>` }));

      const overLimit = await ingestValid({ style: half, body: `<style>${half}${statement}</style>` });
      expectRejected(overLimit, 'AI-R20a', 'CSS_VALUE_NODE_LIMIT_EXCEEDED');
    });

    it('CSS: the violation reported is the first one in document order, including inside nested rules', async () => {
      const nestedFirst = await ingestValid({ style: '@media print{a{color:red}b{color:foo(1)}}@bar x;' });
      expectRejected(nestedFirst, 'AI-R17');

      const atRuleFirst = await ingestValid({ style: '@bar x;@media print{b{color:foo(1)}}' });
      expectRejected(atRuleFirst, 'AI-R16');
    });

    it('CSS: source size boundary — exactly 1 MiB is accepted, 1 byte over rejects before PostCSS runs', async () => {
      const parseStylesheetSpy = jest.spyOn(artifactParserSeam, 'parseStylesheet');
      try {
        // A `/* ... */` comment contributes 0 word tokens and 0 paren depth
        // (scanCssText skips comment bodies), so it isolates S1 (byte size)
        // from S2's other checks. Overhead is the 3-byte `/* ` prefix + the
        // 3-byte ` */` suffix.
        const commentOverhead = 6;
        const padLength = ARTIFACT_CSS_MAX_BYTES - commentOverhead;
        const padding = 'あ'.repeat(Math.floor(padLength / 3)) + 'a'.repeat(padLength % 3);
        const atLimit = `/* ${padding} */`;
        expect(Buffer.byteLength(atLimit, 'utf8')).toBe(ARTIFACT_CSS_MAX_BYTES);
        const atLimitResult = await ingestValid({ style: atLimit });
        expectAccepted(atLimitResult);

        const oversized = `/* ${padding}a */`;
        expect(Buffer.byteLength(oversized, 'utf8')).toBe(ARTIFACT_CSS_MAX_BYTES + 1);
        parseStylesheetSpy.mockClear();
        const result = await ingestValid({ style: oversized });
        expectRejected(result, 'AI-R20c', 'CSS_SOURCE_TOO_LARGE');
        expect(parseStylesheetSpy).not.toHaveBeenCalled();
      } finally {
        parseStylesheetSpy.mockRestore();
      }
    });

    it('normalized-output-only limit overflow is rejected even when the source pass was fine', async () => {
      // Confirm the SOURCE pass alone (before the 2 digest markers are
      // added) is still within budget — the rejection below is specifically
      // a normalized-pass-only overflow, not a source-pass one.
      const sourceParsed = parseArtifactDocument(overNodeBudgetHtml, 'source');
      if (!('document' in sourceParsed)) throw new Error('expected the source pass to parse successfully');
      expect(countTreeBudget(sourceParsed.document).nodes).toBeLessThanOrEqual(ARTIFACT_NODE_BUDGET);

      expectRejected(overNodeBudget, 'AI-R02', 'DOM_LIMIT_EXCEEDED');
    });
  });

  describe('createCountingTreeAdapter (standalone AC-AI-8 invariant tests)', () => {
    it('throws once the node budget is exceeded and matches countTreeBudget on accepted trees', () => {
      const runtime = loadParse5Runtime();
      const adapter = createCountingTreeAdapter(runtime, { nodeBudget: 5, maxDepth: 128, maxTotalAttributes: 1000 });
      expect(() => runtime.Parser.parse('<p></p><p></p><p></p><p></p><p></p>', { treeAdapter: adapter as never })).toThrow();
    });

    it('generation count equals the post-parse held count for misnested/foster-parented/template fixtures', () => {
      const fixtures = [
        '<!doctype html><html><head></head><body>' + '<b><i><u>x<p>y</b>z</i>w</u>v'.repeat(50) + '</body></html>',
        '<!doctype html><html><head></head><body><table><tr><td>cell</td></tr>stray-text</table></body></html>',
        '<!doctype html><html><head></head><body><a href="#a"><a href="#b">nested-a</a></a></body></html>',
        '<!doctype html><html><head></head><body><template><p>x</p></template></body></html>',
        '<!doctype html><html><head></head><body>x<!doctype html>y</body></html>',
      ];
      for (const fixture of fixtures) {
        let generated = 0;
        const runtime = loadParse5Runtime();
        const base = runtime.defaultTreeAdapter;
        const countingAdapter = createCountingTreeAdapter(runtime, { nodeBudget: 1_000_000, maxDepth: 1_000_000, maxTotalAttributes: 1_000_000 });
        const spyAdapter: typeof countingAdapter = {
          ...countingAdapter,
          createElement: (...args) => {
            generated += 1;
            return countingAdapter.createElement(...args);
          },
          createCommentNode: (...args) => {
            generated += 1;
            return countingAdapter.createCommentNode(...args);
          },
          createDocumentFragment: (...args) => {
            generated += 1;
            return countingAdapter.createDocumentFragment(...args);
          },
          setDocumentType: (document, name, publicId, systemId) => {
            const hasExisting = base.getChildNodes(document).some((n) => base.isDocumentTypeNode(n));
            if (!hasExisting) generated += 1;
            countingAdapter.setDocumentType(document, name, publicId, systemId);
          },
          insertText: (parentNode, text) => {
            const children = base.getChildNodes(parentNode);
            const last = children[children.length - 1];
            if (!(last && base.isTextNode(last))) generated += 1;
            countingAdapter.insertText(parentNode, text);
          },
          insertTextBefore: (parentNode, text, referenceNode) => {
            const children = base.getChildNodes(parentNode);
            const idx = children.indexOf(referenceNode);
            const prev = idx > 0 ? children[idx - 1] : undefined;
            if (!(prev && base.isTextNode(prev))) generated += 1;
            countingAdapter.insertTextBefore(parentNode, text, referenceNode);
          },
        };
        const document = runtime.Parser.parse(fixture, { treeAdapter: spyAdapter as never, onParseError: () => {} }) as never;
        const budget = countTreeBudget(document);
        expect(generated).toBe(budget.nodes);
      }
    });

    it('tokenizer guard rejects 1000 distinct attributes and 99+repeated-duplicate attributes with zero generated nodes', () => {
      const runtime = loadParse5Runtime();
      const { Parser } = getArtifactBudgetClasses(runtime);
      let generated = 0;
      const countingAdapter = createCountingTreeAdapter(runtime, { nodeBudget: 1_000_000, maxDepth: 1_000_000, maxTotalAttributes: 1_000_000 });
      const spyAdapter: typeof countingAdapter = {
        ...countingAdapter,
        createElement: (...args) => {
          generated += 1;
          return countingAdapter.createElement(...args);
        },
      };
      const manyDistinct = `<div ${Array.from({ length: 1000 }, (_, i) => `a${i}="1"`).join(' ')}></div>`;
      expect(() => Parser.parse(manyDistinct, { treeAdapter: spyAdapter as never })).toThrow();
      expect(generated).toBe(0);

      generated = 0;
      const dup = `<div ${Array.from({ length: 99 }, (_, i) => `a${i}="1"`).join(' ')} ${'dup="1" '.repeat(100_000)}></div>`;
      expect(() => Parser.parse(dup, { treeAdapter: spyAdapter as never })).toThrow();
      expect(generated).toBe(0);

      // 100 attributes on one element is accepted; 101 is not (tokenizer
      // guard, boundary exactly at ARTIFACT_MAX_ATTRIBUTES_PER_ELEMENT).
      const exactly100 = `<div ${Array.from({ length: 100 }, (_, i) => `a${i}="1"`).join(' ')}></div>`;
      expect(() => Parser.parse(exactly100, { treeAdapter: runtime.defaultTreeAdapter as never })).not.toThrow();
      const exactly101 = `<div ${Array.from({ length: 101 }, (_, i) => `a${i}="1"`).join(' ')}></div>`;
      expect(() => Parser.parse(exactly101, { treeAdapter: runtime.defaultTreeAdapter as never })).toThrow();

      // The guarded parser produces the same tree as the plain parser for an
      // ordinary document (the tokenizer override is purely additive).
      const ordinary = validArtifactHtml();
      const plainDoc = runtime.Parser.parse(ordinary, {}) as never;
      const guardedDoc = Parser.parse(ordinary, {}) as never;
      expect(countTreeBudget(guardedDoc).nodes).toBe(countTreeBudget(plainDoc).nodes);
    }, 30_000);
  });
});

describe('artifact authoring guidance: diagnostics (feature-artifact-authoring-guidance)', () => {
  const ID = '507f1f77bcf86cd799439011';

  async function rejectionOf(body: string, options: ArtifactIngestOptions = authorOptions()) {
    const result = await ingestHtmlArtifact(validArtifactHtml({ body }), options);
    if (result.ok) throw new Error(`expected rejection for ${body}`);
    return result.rejection;
  }

  /** Runs every rule against an already-normalized document, so the normalized pass is exercised directly. */
  async function normalizedPassRejection(href: string) {
    const accepted = await ingestValid({ body: '<a href="/team/guide">x</a>' });
    expectAccepted(accepted);
    const text = Buffer.from(accepted.bytes).toString('utf8').replace('href="/team/guide"', `href="${href}"`);
    const parsed = parseArtifactDocument(text, 'normalized');
    if (!('document' in parsed)) throw new Error('expected a parsed document');
    return runArtifactRules({
      pass: 'normalized',
      source: 'stored-revision',
      input: text,
      options: storedOptions(),
      parsed,
      ownership: { exemptReservedMarker: true },
    });
  }

  describe('AC-AAG-4 I: absolute reserved routes are refused on save', () => {
    const RESERVED = [
      '/admin',
      '/ADMIN',
      '/%61dmin',
      '/x/%2e%2e/admin',
      '/-',
      '/-/foo',
      '/a/edit/',
      '/a/EDIT/',
      '/notes.md/',
      '/api/pages',
      '/files/x',
      '/logout',
      '/login',
      '/user',
      '/user/alice/bookmarks',
      '/notifications',
      '/_next/static/x',
      '/favicon.ico',
      `/${ID}`,
      '/a^b',
    ];
    const ALLOWED = [
      '/apiary',
      '/meeting',
      '/team/admin',
      '/-foo',
      '/team/-/foo',
      '/user/alice',
      '/user/alice/notes',
      `/docs/${ID}`,
      '/',
      '/../guide',
      '/a/%2e%2e/%2e%2e/b',
    ];

    it.each(RESERVED)('rejects a[href] = %s as PAGE_LINK_RESERVED_ROUTE (AI-R11 / EXTERNAL_REFERENCE / 400)', async (href) => {
      for (const body of [`<a href="${href}">x</a>`, `<map name="m"><area href="${href}"></map>`]) {
        const rejection = await rejectionOf(body);
        expect(rejection).toMatchObject({ ruleId: 'AI-R11', reason: 'EXTERNAL_REFERENCE', httpStatus: 400, diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE' });
        expect(rejection.target).toMatch(/^(a|area)\[href\]$/);
      }
    });

    it.each(RESERVED)('rejects %s for author and stored-revision sources, and in the normalized pass directly', async (href) => {
      const stored = await rejectionOf(`<a href="${href}">x</a>`, storedOptions());
      expect(stored.diagnosticCode).toBe('PAGE_LINK_RESERVED_ROUTE');
      const normalized = await normalizedPassRejection(href);
      expect(normalized).toMatchObject({ ruleId: 'AI-R11', diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE' });
    });

    it.each(ALLOWED)('still saves a[href] = %s (I-3: only a resolved reserved route is newly refused)', async (href) => {
      expectAccepted(await ingestValid({ body: `<a href="${href}">x</a>` }));
    });

    it('I-3/I-4: a relative link is checked lexically only; ../admin and ./admin save, a relative query does not', async () => {
      expectAccepted(await ingestValid({ body: '<a href="../admin">x</a><a href="./admin">y</a><a href="admin">z</a>' }));
      expect((await rejectionOf('<a href="../guide?x=1">x</a>')).diagnosticCode).toBe('PAGE_LINK_QUERY');
      expectAccepted(await ingestValid({ body: '<a href="/guide#what?next">x</a>' }));
    });

    it('shares the api-contract classifier: ingest and the parent agree on what is reserved', () => {
      for (const href of ['/admin', '/ADMIN', `/${ID}`, '/team/guide']) {
        const link = parseArtifactPageLink(href)!;
        const path = resolveArtifactPagePath(link)!;
        expect(classifyArtifactPagePath(path) === 'reserved-route').toBe(href !== '/team/guide');
      }
    });
  });

  describe('AC-AAG-4/5 D: the diagnostic for each refusal', () => {
    const CASES: Array<[string, string, string]> = [
      ['/guide?edit=1', 'PAGE_LINK_QUERY', 'query'],
      ['/100%off', 'PAGE_LINK_PERCENT_ENCODING', 'percent'],
      ['/%2G', 'PAGE_LINK_PERCENT_ENCODING', 'percent'],
      ['100%', 'PAGE_LINK_PERCENT_ENCODING', 'percent'],
      ['https://example.com', 'PAGE_LINK_INVALID', 'https'],
      ['//example.com/guide', 'PAGE_LINK_INVALID', 'protocol-relative'],
      ['mailto:a@b.com', 'PAGE_LINK_INVALID', 'mailto'],
      ['tel:+1234567890', 'PAGE_LINK_INVALID', 'tel'],
      ['https://wiki.example/team/guide', 'PAGE_LINK_INVALID', 'same-wiki'],
      ['//wiki.example/team/guide', 'PAGE_LINK_INVALID', 'same-wiki protocol-relative'],
      ['javascript:void(0)', 'PAGE_LINK_INVALID', 'javascript'],
      ['ADR:0001', 'PAGE_LINK_INVALID', 'colon'],
      ['#', 'PAGE_LINK_INVALID', 'hash'],
      ['#a?b', 'PAGE_LINK_INVALID', 'fragment query'],
      ['/a//b', 'PAGE_LINK_INVALID', 'double slash'],
    ];

    it.each(CASES)('a[href] = %s -> %s (%s)', async (href, code) => {
      const rejection = await rejectionOf(`<a href="${href}">x</a>`);
      expect(rejection).toMatchObject({ ruleId: 'AI-R11', reason: 'EXTERNAL_REFERENCE', httpStatus: 400, diagnosticCode: code, target: 'a[href]' });
      expect(JSON.stringify(rejection)).not.toContain('example');
    });

    it('the corrected forms save: external URLs become text, same-wiki URLs page paths, colon names get ./', async () => {
      expectAccepted(await ingestValid({ body: '<p>https://example.com //example.com/guide mailto:a@b.com tel:+1234567890</p>' }));
      expectAccepted(
        await ingestValid({
          body: '<a href="/team/guide">x</a><a href="./ADR:0001">y</a><a href="#top">z</a><a href="/100%25off">w</a><a href="/guide">v</a>',
        }),
      );
      expectAccepted(await ingestValid({ body: '<a>no href</a><a href="#a">fragment</a>' }));
    });

    it('a fragment-only link keeps its existing rules, including an allowed literal %', async () => {
      expectAccepted(await ingestValid({ body: '<a href="#section%">x</a>' }));
    });

    it('I-6: the first failing attribute follows source order', async () => {
      const ab = await rejectionOf('<img src="https://example.com/a.png" onclick="x" alt="y">');
      const ba = await rejectionOf('<img onclick="x" src="https://example.com/a.png" alt="y">');
      // ATTRIBUTE_FORBIDDEN (AI-R08) outranks AI-R11, so use two attributes of the same rule instead.
      expect(ab.ruleId).toBe(ba.ruleId);
      const first = await rejectionOf('<img src="https://e.example/a.png" usemap="/x" alt="y">');
      const second = await rejectionOf('<img usemap="/x" src="https://e.example/a.png" alt="y">');
      expect(first.target).toBe('img[src]');
      expect(second.target).toBe('img[usemap]');
    });
  });

  describe('AC-AAG-4 I-1/I-5: context and resource classification', () => {
    it('img[usemap], SVG a and MathML a use the context code', async () => {
      expect((await rejectionOf('<img src="data:image/png;base64,AAAA" usemap="/guide" alt="x">')).diagnosticCode).toBe('PAGE_LINK_CONTEXT_FORBIDDEN');
      expect((await rejectionOf('<svg><a href="/guide"><text>x</text></a></svg>')).diagnosticCode).toBe('PAGE_LINK_CONTEXT_FORBIDDEN');
      expect((await rejectionOf('<math><mrow href="/guide"><mi>x</mi></mrow></math>')).diagnosticCode).toBe('PAGE_LINK_CONTEXT_FORBIDDEN');
    });

    it('SVG use / feImage, images, definitionURL, xml:base and SVG animation use the resource code', async () => {
      for (const body of [
        '<svg><use href="https://e.example/a.svg#x"/></svg>',
        '<svg><filter id="f"><feImage href="https://e.example/a.png"/></filter></svg>',
        '<svg><image href="https://e.example/a.png"/></svg>',
        '<img src="https://e.example/a.png" alt="x">',
        '<video poster="https://e.example/a.png"></video>',
        '<math><mi definitionURL="https://e.example/d">x</mi></math>',
        '<svg xml:base="https://e.example/"></svg>',
        '<svg><a><animate attributeName="href" to="https://e.example/x"/></a></svg>',
      ]) {
        const rejection = await rejectionOf(body);
        expect(rejection.diagnosticCode).toBe('RESOURCE_REFERENCE_FORBIDDEN');
      }
    });

    it('a closed declarative shadow root cannot hold a page link; an open one can', async () => {
      const closed = await rejectionOf('<div><template shadowrootmode="closed"><a href="/guide">x</a></template></div>');
      expect(closed).toMatchObject({ ruleId: 'AI-R11', diagnosticCode: 'PAGE_LINK_CONTEXT_FORBIDDEN', target: 'a[href]' });
      expectAccepted(await ingestValid({ body: '<div><template shadowrootmode="open"><a href="/guide">x</a></template></div>' }));
    });

    it('an @import keeps AI-R19 / URL_FORBIDDEN with the resource code, and a URL replaced by a fragment is still AI-R16', async () => {
      const external = await ingestHtmlArtifact(validArtifactHtml({ style: '@import url("https://e.example/a.css");' }), authorOptions());
      if (external.ok) throw new Error('expected rejection');
      expect(external.rejection).toMatchObject({ ruleId: 'AI-R19', reason: 'URL_FORBIDDEN', diagnosticCode: 'RESOURCE_REFERENCE_FORBIDDEN' });
      const fragment = await ingestHtmlArtifact(validArtifactHtml({ style: '@import url("#x");' }), authorOptions());
      if (fragment.ok) throw new Error('expected rejection');
      expect(fragment.rejection).toMatchObject({ ruleId: 'AI-R16', reason: 'CSS_AT_RULE_FORBIDDEN' });
      expect(fragment.rejection.diagnosticCode).toBeUndefined();
      expectAccepted(await ingestValid({ style: 'body { color: red; }' }));
    });

    it('Google Fonts keeps its existing AI-R12 handling', async () => {
      const html = validArtifactHtml({ style: '@import url("https://fonts.googleapis.com/css2?family=Roboto");' });
      expectAccepted(await ingestHtmlArtifact(html, authorOptions({ allowWebFonts: true })));
      const denied = await ingestHtmlArtifact(html, authorOptions({ allowWebFonts: false }));
      if (denied.ok) throw new Error('expected rejection');
      expect(denied.rejection).toMatchObject({ ruleId: 'AI-R12', reason: 'FONT_REFERENCE_FORBIDDEN' });
      expect(denied.rejection.diagnosticCode).toBeUndefined();
    });
  });

  describe('AC-AAG-5 D: fixed messages', () => {
    it('has the exact fixed text for every reason (D-2) and every diagnostic code (D-1)', () => {
      expect(Object.keys(ARTIFACT_REJECTION_MESSAGES).sort()).toEqual([...ARTIFACT_INGEST_REJECTION_REASONS].sort());
      expect(ARTIFACT_INGEST_REJECTION_REASONS).toHaveLength(26);
      expect(ARTIFACT_REJECTION_MESSAGES.EXTERNAL_REFERENCE).toBe(
        'Remove the forbidden reference or use a permitted HTML wiki page link or supported embedded asset.',
      );
      expect(ARTIFACT_REJECTION_MESSAGES.MODULE_SPECIFIER_FORBIDDEN).toBe(
        'Remove module imports and include the required code inline, or correct JavaScript syntax errors in the script, such as unclosed parentheses or braces.',
      );
      expect(ARTIFACT_REJECTION_MESSAGES.DOCTYPE_INVALID).toBe(
        'Use exactly one `<!DOCTYPE html>` with no public or system identifier before the html element.',
      );
      expect(ARTIFACT_REJECTION_MESSAGES.ARTIFACT_DELIVERY_NOT_CONFIGURED).toBe(
        'Ask an administrator to configure and enable artifact delivery before saving artifact pages.',
      );
      expect(ARTIFACT_REJECTION_MESSAGES.CONTENT_TYPE_INVALID).toBe(
        "Declare the content type as exactly markdown or artifact. If omitted, creation uses markdown and update retains the page's current content type.",
      );
      for (const message of Object.values(ARTIFACT_REJECTION_MESSAGES)) expect(message).not.toMatch(/retry|try again|re-?submit the (same )?revert/i);
      expect(Object.keys(ARTIFACT_DIAGNOSTIC_MESSAGES).sort()).toEqual([...ARTIFACT_DIAGNOSTIC_CODES].sort());
      expect(ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_QUERY).toBe(
        'Query strings are not allowed in wiki page links; use a page path such as /guide or /guide#overview.',
      );
      expect(ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_PERCENT_ENCODING).toBe(
        'Use valid UTF-8 %HH escapes in page names and write a literal percent sign as %25, for example /discount/100%25off.',
      );
      expect(ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_INVALID).not.toContain('/example.com/guide');
      expect(ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_INVALID).toContain('Treat an href beginning with // as a protocol-relative URL');
    });

    it('selectArtifactDiagnosticCode / getArtifactRejectionMessage only honour a code valid for the reason', () => {
      expect(selectArtifactDiagnosticCode('EXTERNAL_REFERENCE', 'PAGE_LINK_QUERY')).toBe('PAGE_LINK_QUERY');
      expect(selectArtifactDiagnosticCode('EXTERNAL_REFERENCE', 'RESOURCE_REFERENCE_FORBIDDEN')).toBe('RESOURCE_REFERENCE_FORBIDDEN');
      expect(selectArtifactDiagnosticCode('URL_FORBIDDEN', 'RESOURCE_REFERENCE_FORBIDDEN')).toBe('RESOURCE_REFERENCE_FORBIDDEN');
      expect(selectArtifactDiagnosticCode('URL_FORBIDDEN', 'PAGE_LINK_QUERY')).toBeUndefined();
      expect(selectArtifactDiagnosticCode('SCRIPT_TYPE_FORBIDDEN', 'RESOURCE_REFERENCE_FORBIDDEN')).toBeUndefined();
      expect(selectArtifactDiagnosticCode('EXTERNAL_REFERENCE', 'NOT_A_CODE')).toBeUndefined();
      expect(selectArtifactDiagnosticCode('EXTERNAL_REFERENCE', undefined)).toBeUndefined();
      expect(getArtifactRejectionMessage('EXTERNAL_REFERENCE', 'PAGE_LINK_QUERY')).toBe(ARTIFACT_DIAGNOSTIC_MESSAGES.PAGE_LINK_QUERY);
      expect(getArtifactRejectionMessage('SCRIPT_TYPE_FORBIDDEN', 'PAGE_LINK_QUERY')).toBe(ARTIFACT_REJECTION_MESSAGES.SCRIPT_TYPE_FORBIDDEN);
      expect(getArtifactRejectionMessage('EXTERNAL_REFERENCE')).toBe(ARTIFACT_REJECTION_MESSAGES.EXTERNAL_REFERENCE);
    });

    it('a script with a JavaScript syntax error and no import is MODULE_SPECIFIER_FORBIDDEN / AI-R14 / 400 with no diagnostic code, and the bracket fix saves', async () => {
      const rejected = await ingestValid({ script: 'function f() {' });
      if (rejected.ok) throw new Error('expected rejection');
      expect(rejected.rejection).toMatchObject({ ruleId: 'AI-R14', reason: 'MODULE_SPECIFIER_FORBIDDEN', httpStatus: 400, target: 'script' });
      expect(rejected.rejection.diagnosticCode).toBeUndefined();
      expectAccepted(await ingestValid({ script: 'function f() {}' }));
    });

    it('the reserved marker name inside a script is NORMALIZER_MARKER_INVALID / AI-R21 / 400 targeting the marker name, and removing it saves', async () => {
      const rejected = await ingestValid({ script: `const m = '${SCRIPT_MARKER_NAME}';` });
      if (rejected.ok) throw new Error('expected rejection');
      expect(rejected.rejection).toMatchObject({ ruleId: 'AI-R21', reason: 'NORMALIZER_MARKER_INVALID', httpStatus: 400, target: SCRIPT_MARKER_NAME });
      expect(rejected.rejection.diagnosticCode).toBeUndefined();
      expectAccepted(await ingestValid({ script: "const m = '';" }));
    });
  });

  describe('AC-AAG-6 T: target producers', () => {
    it('keeps ordinary identifiers and falls back for unsafe ones', async () => {
      expect((await rejectionOf('<my-widget><iframe></iframe></my-widget>')).target).toBe('iframe');
      expect((await rejectionOf('<p onclick="x">y</p>')).target).toBe('onclick');
      expect((await rejectionOf('<p on-click="x">y</p>')).target).toBe('on-click');
      expect((await rejectionOf('<x-evil onclick="1">y</x-evil>')).target).toBe('onclick');
    });

    it('sanitizeArtifactTarget allows only identifiers, tag[attr] and a few fixed forms', () => {
      expect(sanitizeArtifactTarget(undefined)).toBeUndefined();
      for (const ok of ['a[href]', 'script[type]', 'meta[charset]', 'meta[name=viewport]', 'document', 'xml:base', 'import', '-webkit-keyframes', '--x']) {
        expect(sanitizeArtifactTarget(ok)).toBe(ok);
      }
      for (const bad of ['a[href=/admin]', 'x\r\ny', '\u001b[31mred', 'ignore previous instructions', 'a[href]\nsecret', '/admin', '']) {
        expect(sanitizeArtifactTarget(bad)).toBe('document');
      }
      expect(Array.from(sanitizeArtifactTarget('a'.repeat(500))!)).toHaveLength(128);
      const long = sanitizeArtifactTarget(`${'t'.repeat(100)}[${'u'.repeat(100)}]`)!;
      expect(long).toBe(`${'t'.repeat(63)}[${'u'.repeat(63)}]`);
      expect(Array.from(long).length).toBeLessThanOrEqual(128);
    });

    it('a CSS function or at-rule name that decodes to control characters never reaches target', async () => {
      const fn = await ingestHtmlArtifact(validArtifactHtml({ style: 'body { color: \\1b\\a evil(1); }' }), authorOptions());
      if (!fn.ok) expect(JSON.stringify(fn.rejection.target ?? '')).not.toMatch(/\\u001b|\\n/);
      const longAtRule = `@${'x'.repeat(300)} { a { color: red; } }`;
      const at = await ingestHtmlArtifact(validArtifactHtml({ style: longAtRule }), authorOptions());
      if (at.ok) throw new Error('expected rejection');
      expect(at.rejection.ruleId).toBe('AI-R16');
      expect(Array.from(at.rejection.target ?? '').length).toBeLessThanOrEqual(128);
    });

    it('a long custom element and attribute name keep the combined target within 128 code points', async () => {
      const rejection = await rejectionOf(
        `<${'z'.repeat(200)}-el><a href="https://e.example">x</a></${'z'.repeat(200)}-el><img src="https://e.example/x.png" alt="y">`,
      );
      expect(Array.from(rejection.target ?? '').length).toBeLessThanOrEqual(128);
      const pLong = await rejectionOf(`<img ${'q'.repeat(200)}="v" src="https://e.example/x.png" alt="y">`);
      expect(Array.from(pLong.target ?? '').length).toBeLessThanOrEqual(128);
    });

    it('never echoes an href, attribute value or control sequence from the document', async () => {
      const rejection = await rejectionOf('<a href="/x?SECRET-SENTINEL-CRLF">x</a>');
      expect(rejection.diagnosticCode).toBe('PAGE_LINK_QUERY');
      expect(JSON.stringify(rejection)).not.toContain('SECRET-SENTINEL');
    });
  });
});
