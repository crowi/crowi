import type { CodeBlockRenderer, PluginContext, RenderContext, RendererRegistry, RenderResult } from '@crowi/plugin-api';
import plantumlPlugin, { createPlantUmlRenderer, plantumlConfigSchema } from './index';
import { encode } from './encoder';

/**
 * Minimal RenderContext stub — only `log` is consulted by the plugin.
 * `auth` / `cache` are intentionally absent because the PlantUML
 * renderer does not call them at the render seam. `actor` became a
 * required `RenderContext` field in feature-plugin-renderer-mermaid
 * Phase 1 (spec §6, admission control) — PlantUML never reads it (it
 * declares no `admissionControl`), so a fixed `'system'` actor is fine
 * here.
 */
const stubCtx: RenderContext = {
  mode: 'view',
  actor: { kind: 'system' },
  log: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
};

const DEFAULT_CONFIG = plantumlConfigSchema.parse({});

const FAKE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0 L10 10"/></svg>';

const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();

/** The SVG document carried by the rendered `<img>`'s `data:` URL. */
function decodeSrcSvg(html: string): string {
  const match = /src="data:image\/svg\+xml;base64,([^"]*)"/.exec(html);
  if (!match) throw new Error(`no svg data URL in: ${html}`);
  return Buffer.from(match[1], 'base64').toString('utf8');
}

beforeAll(() => {
  // Override Node's global fetch with a per-suite jest mock so each
  // test can drive the response shape (success / 5xx / abort).
  (globalThis as unknown as { fetch: typeof fetchMock }).fetch = fetchMock;
});

afterAll(() => {
  delete (globalThis as Partial<{ fetch: unknown }>).fetch;
});

beforeEach(() => {
  fetchMock.mockReset();
});

describe('@crowi/plugin-renderer-plantuml plugin contract', () => {
  it('exports a CrowiPlugin with the expected name + version', () => {
    expect(plantumlPlugin.name).toBe('@crowi/plugin-renderer-plantuml');
    expect(plantumlPlugin.version).toBe('0.1.0-dev');
    expect(typeof plantumlPlugin.registerRenderer).toBe('function');
  });

  it('declares a configSchema with serverUrl + outputFormat defaults', () => {
    const parsed = plantumlConfigSchema.parse({});
    expect(parsed.serverUrl).toBe('http://plantuml:8080');
    expect(parsed.outputFormat).toBe('svg');
  });

  it('rejects an invalid serverUrl', () => {
    expect(() => plantumlConfigSchema.parse({ serverUrl: 'not-a-url' })).toThrow();
  });

  it('accepts svg / png outputFormat values', () => {
    expect(plantumlConfigSchema.parse({ outputFormat: 'png' }).outputFormat).toBe('png');
    expect(() => plantumlConfigSchema.parse({ outputFormat: 'gif' as 'svg' })).toThrow();
  });
});

/**
 * feature-renderer-plugin-boundary Phase 2 — `reconfigure` completes the
 * "admin edits trigger reconfigure(ctx) which re-registers so the
 * renderer closure picks up the new serverUrl/outputFormat" behaviour
 * the plugin's own `registerRenderer` doc comment already described, by
 * capturing the live registry `registerRenderer` receives
 * (`liveRegistry`, module-level) so `reconfigure(ctx)` — which only gets
 * `ctx`, no registry, per `PluginContext`'s deliberately thin surface —
 * can re-register against it. Needed so an admin-API `serverUrl` change
 * takes effect without an api process restart (e.g.
 * `packages/e2e/tests/renderer-plugins.spec.ts` pointing PlantUML at a
 * locally-reachable server).
 */
describe('reconfigure — re-registers the live "plantuml" code-block renderer with fresh config', () => {
  function captureRegistry(): { registry: RendererRegistry; registered: { lang: string; renderer: CodeBlockRenderer }[] } {
    const registered: { lang: string; renderer: CodeBlockRenderer }[] = [];
    const registry: RendererRegistry = {
      addUnifiedPlugin: () => undefined,
      addNodeRenderer: () => undefined,
      addCodeBlockRenderer: (lang, renderer) => {
        registered.push({ lang, renderer: renderer as CodeBlockRenderer });
      },
      addEmbedTag: () => undefined,
      addUrlInlineExpander: () => undefined,
      addStylesheet: () => undefined,
    };
    return { registry, registered };
  }

  function buildPluginCtx(config: ReturnType<typeof plantumlConfigSchema.parse>): PluginContext {
    return {
      config: <T>() => config as T,
      dependencyConfig: () => {
        throw new Error('not used by this test');
      },
      setConfig: async () => undefined,
      pageMetadata: { get: async () => null, set: async () => undefined, remove: async () => undefined },
      model: () => undefined,
      log: stubCtx.log,
      actor: { kind: 'system' },
    } as unknown as PluginContext;
  }

  it('registerRenderer registers exactly one "plantuml" CodeBlockRenderer built from the initial config', () => {
    const { registry, registered } = captureRegistry();
    plantumlPlugin.registerRenderer?.(registry, buildPluginCtx(plantumlConfigSchema.parse({ serverUrl: 'http://plantuml:8080' })));

    expect(registered).toHaveLength(1);
    expect(registered[0].lang).toBe('plantuml');
  });

  it('reconfigure re-registers "plantuml" a second time, and the NEW renderer instance actually fetches against the NEW serverUrl', async () => {
    const { registry, registered } = captureRegistry();
    plantumlPlugin.registerRenderer?.(registry, buildPluginCtx(plantumlConfigSchema.parse({ serverUrl: 'http://plantuml:8080' })));
    expect(registered).toHaveLength(1);

    plantumlPlugin.reconfigure?.(buildPluginCtx(plantumlConfigSchema.parse({ serverUrl: 'http://localhost:8080' })));
    expect(registered).toHaveLength(2);
    expect(registered[1].lang).toBe('plantuml');

    // Prove it's not just A re-registration event but a GENUINELY
    // different renderer bound to the new config: drive the SECOND
    // registration's render() and assert the fetch target reflects the
    // reconfigured serverUrl, not the original one.
    fetchMock.mockResolvedValueOnce(new Response(FAKE_SVG, { status: 200 }));
    await registered[1].renderer.render({ lang: 'plantuml', source: 'A -> B' }, stubCtx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).toMatch(/^http:\/\/localhost:8080\/svg\//);
  });

  it('reconfigure before registerRenderer ever ran is a no-op (nothing to refresh yet, no throw)', () => {
    jest.isolateModules(() => {
      // Re-require the module fresh so its module-level `liveRegistry`
      // starts undefined — the file-scope `plantumlPlugin` import above
      // was already `registerRenderer`-ed by the two tests before this
      // one, so it can't demonstrate the "never registered" branch.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const freshModule = require('./index') as typeof import('./index');
      expect(() => freshModule.default.reconfigure?.(buildPluginCtx(plantumlConfigSchema.parse({})))).not.toThrow();
    });
  });
});

describe('encoder', () => {
  it('round-trips a known diagram into the expected encoded prefix', () => {
    const encoded = encode('@startuml\nA -> B\n@enduml');
    expect(typeof encoded).toBe('string');
    expect(encoded.length).toBeGreaterThan(8);
    // PlantUML encoder uses its custom URL-safe alphabet — letters,
    // digits, underscore, hyphen. Strictly speaking it can also emit
    // the `?` sentinel but not for short bodies; we just assert no
    // slashes / pluses / equals (would indicate raw base64 leak).
    expect(encoded).not.toMatch(/[/+=]/);
  });

  it('produces a deterministic encoding for the same input', () => {
    const a = encode('A -> B');
    const b = encode('A -> B');
    expect(a).toBe(b);
  });

  // This value is PlantUML's own published example encoding
  // (https://plantuml.com/server: "For example, SyfFKj2rKt3CoKnELR1Io4ZDoSa70000
  // is the encoded form of: Bob -> Alice : hello"), not a snapshot captured
  // from this plugin's own output — the only test here asserting the
  // encoder's output is CORRECT rather than merely well-formed. The four
  // assertions above accept anything string-shaped and deterministic,
  // including a completely wrong encoding.
  it('matches the encoding PlantUML itself publishes for a known diagram', () => {
    expect(encode('Bob -> Alice : hello')).toBe('SyfFKj2rKt3CoKnELR1Io4ZDoSa70000');
  });
});

describe('render path (success)', () => {
  it('fetches the configured URL with the encoded diagram + embeds SVG output', async () => {
    fetchMock.mockResolvedValueOnce(new Response(FAKE_SVG, { status: 200 }));

    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: '@startuml\nA -> B\n@enduml' }, stubCtx)) as RenderResult;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).toMatch(/^http:\/\/plantuml:8080\/svg\//);
    expect(result.ttlSec).toBe(60 * 60);
    expect(result.error).toBeUndefined();
  });

  it('embeds the sanitized svg as a data-url img with dimensions and a matching sidecar', async () => {
    const dirty =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><script>bad()</script><a href="https://safe.example/x"><path d="M0 0 L10 10"/></a></svg>';
    fetchMock.mockResolvedValueOnce(new Response(dirty, { status: 200 }));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'A -> B' }, stubCtx)) as RenderResult;

    expect(result.html).toMatch(
      /^<img class="diagram-embed plantuml-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready" alt="PlantUML diagram" src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+" width="100" height="50">$/,
    );
    const svg = decodeSrcSvg(result.html);
    expect(svg).toContain('<path');
    expect(svg).not.toContain('script');
    expect(svg).not.toContain('https://safe.example/x');
    expect(result.structured?.node).toMatchObject({
      type: 'crowiDiagram',
      kind: 'plantuml',
      alt: 'PlantUML diagram',
      image: { mediaType: 'image/svg+xml', base64: Buffer.from(svg, 'utf8').toString('base64'), width: 100, height: 50 },
    });
  });

  it('never emits inline svg markup or comments from a crafted server response', async () => {
    const crafted = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><!--><p><iframe srcdoc="x"></iframe></p>--><path d="M0 0"/></svg>';
    fetchMock.mockResolvedValueOnce(new Response(crafted, { status: 200 }));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.error).toBeUndefined();
    expect(result.html).not.toContain('<svg');
    expect(result.html).not.toContain('<iframe');
    expect(result.html).not.toContain('<!--');
    expect(decodeSrcSvg(result.html)).not.toContain('<!--');
  });

  it('maps a sanitizer-rejected (malformed) SVG response to RenderError code:"unknown" instead of falling back to unsanitized output', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<not-svg-at-all/>', { status: 200 }));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.html).toBe('');
    expect(result.error?.code).toBe('unknown');
  });

  it('renders PNG responses as a base64 data: img', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    fetchMock.mockResolvedValueOnce(new Response(png, { status: 200 }));
    const renderer = createPlantUmlRenderer({ ...DEFAULT_CONFIG, outputFormat: 'png' });
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.html).toContain('<img class="diagram-embed plantuml-embed" data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready"');
    expect(result.html).toContain('data:image/png;base64,');
    expect(result.html).toContain(png.toString('base64'));
  });

  it('hashes only the diagram source in the embed key (serverUrl change invisible)', () => {
    const r1 = createPlantUmlRenderer({ ...DEFAULT_CONFIG, serverUrl: 'http://a.example:8080' });
    const r2 = createPlantUmlRenderer({ ...DEFAULT_CONFIG, serverUrl: 'http://b.example:8080' });
    expect(r1.computeEmbedKey).toBeDefined();
    expect(r2.computeEmbedKey).toBeDefined();
    const k1 = r1.computeEmbedKey!({ lang: 'plantuml', source: 'A -> B' });
    const k2 = r2.computeEmbedKey!({ lang: 'plantuml', source: 'A -> B' });
    expect(k1).toBe(k2);
  });

  it('declares cacheVersion=5 (bumped from 4 — cached inline-SVG rows must not be served again) and aspect-ratio reservation', () => {
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    expect(renderer.cacheVersion).toBe(5);
    expect(renderer.reservation).toEqual({ variant: 'aspect', aspectRatio: 16 / 9 });
  });

  // RFC-0023 §1/§10 — the crowiDiagram structured sidecar.
  describe('structured sidecar (RFC-0023)', () => {
    it('SVG mode: an underivable viewBox falls back to html-only (an unsized <img>, no structured)', async () => {
      const noViewBox = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10"/></svg>';
      fetchMock.mockResolvedValueOnce(new Response(noViewBox, { status: 200 }));
      const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
      const result = (await renderer.render({ lang: 'plantuml', source: 'A -> B' }, stubCtx)) as RenderResult;
      expect(result.html).toMatch(/^<img class="diagram-embed plantuml-embed" /);
      expect(result.html).not.toContain('width=');
      expect(result.structured).toBeUndefined();
    });

    it('PNG mode: derives dimensions from the IHDR chunk; a non-PNG body falls back to html-only', async () => {
      // 20x10 IHDR (signature + first chunk framing only — enough for the parser).
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0, 0, 0, 13]),
        Buffer.from('IHDR', 'latin1'),
        Buffer.from([0, 0, 0, 20, 0, 0, 0, 10, 8, 6, 0, 0, 0]),
      ]);
      fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(png), { status: 200 }));
      const pngConfig = { ...DEFAULT_CONFIG, outputFormat: 'png' as const };
      const renderer = createPlantUmlRenderer(pngConfig);
      const result = await renderer.render({ lang: 'plantuml', source: 'A -> B' }, stubCtx);
      const structured = (result as { structured?: { node: { image: { width: number; height: number; mediaType: string } } } }).structured;
      expect(structured!.node.image.mediaType).toBe('image/png');
      expect(structured!.node.image.width).toBe(20);
      expect(structured!.node.image.height).toBe(10);

      fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(Buffer.from('not a png')), { status: 200 }));
      const result2 = await renderer.render({ lang: 'plantuml', source: 'A -> C' }, stubCtx);
      expect((result2 as { structured?: unknown }).structured).toBeUndefined();
      expect(result2.html).toContain('data:image/png;base64,');
    });
  });

  it('strips a trailing slash on serverUrl when building the request URL', async () => {
    fetchMock.mockResolvedValueOnce(new Response(FAKE_SVG, { status: 200 }));
    const renderer = createPlantUmlRenderer({ ...DEFAULT_CONFIG, serverUrl: 'http://plantuml:8080/' });
    await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx);
    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).not.toMatch(/\/\/svg\//); // no double slash
  });
});

describe('render path (error)', () => {
  it('maps a thrown network error to RenderError code:"network"', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.html).toBe('');
    expect(result.error?.code).toBe('network');
    expect(result.error?.message).toContain('ECONNREFUSED');
  });

  it('maps an AbortController abort to RenderError code:"timeout"', async () => {
    fetchMock.mockImplementationOnce((_input, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        // Pretend the abort fired by returning an AbortError immediately.
        const onAbort = () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        init?.signal?.addEventListener('abort', onAbort);
        // Trigger abort synchronously for the test rather than waiting
        // for the 10s timer.
        Promise.resolve().then(() => {
          // Cast to a mutable shape to fire the abort manually in
          // the test environment.
          (init?.signal as (AbortSignal & { dispatchEvent?: (e: Event) => void }) | undefined)?.dispatchEvent?.(new Event('abort'));
          onAbort();
        });
      });
    });
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.error?.code).toBe('timeout');
  });

  it('maps a non-2xx response to RenderError code:"network"', async () => {
    fetchMock.mockResolvedValueOnce(new Response('error body', { status: 503 }));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.error?.code).toBe('network');
    expect(result.error?.message).toMatch(/HTTP 503/);
  });

  it('maps a 404 response to RenderError code:"not_found"', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const renderer = createPlantUmlRenderer(DEFAULT_CONFIG);
    const result = (await renderer.render({ lang: 'plantuml', source: 'x' }, stubCtx)) as RenderResult;
    expect(result.error?.code).toBe('not_found');
  });
});
