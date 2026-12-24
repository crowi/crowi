import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type Options } from 'tsup';

const dts = process.env.CROWI_TSUP_DTS !== '0';

const src = (file: string) => path.resolve('src', file);

const browserEntries = () =>
  readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !/\.(test|d)\.ts$/.test(file) && !/^(generated|browser)[\\/]/.test(file))
    .map((file) => path.join('src', file));

// Each file is built on its own, so relative imports have to be rewritten to the
// emitted `.mjs` names instead of being bundled in.
const browserPlugin: NonNullable<Options['esbuildPlugins']>[number] = {
  name: 'crowi-browser',
  setup(build) {
    // tsup lists the entries once, so a file added during `--watch` would be imported but never emitted.
    build.initialOptions.entryPoints = browserEntries();
    build.onResolve({ filter: /^@hono\/zod-openapi$/ }, () => ({ path: src('browser/zod-openapi.ts') }));
    build.onResolve({ filter: /^\.\.?(\/|$)/ }, (args) => {
      if (args.kind === 'entry-point') return undefined;
      const target = path.resolve(args.resolveDir, args.path);
      const suffix = existsSync(`${target}.ts`) ? '.mjs' : '/index.mjs';
      const rewritten = `${args.path.replace(/\/$/, '')}${suffix}`;
      return { path: rewritten, external: true };
    });
    // The root client builds `OpenAPIHono` chains at module load only to derive
    // its type. Replacing the file's contents (a re-export would be rewritten
    // above) keeps them out of the browser.
    build.onLoad({ filter: /[\\/]src[\\/]client\.ts$/ }, () => ({
      contents: readFileSync(src('browser/create-client.ts'), 'utf8'),
      loader: 'ts',
      resolveDir: src('browser'),
    }));
  },
};

// `clean` is off in every config: the package `build` script removes `dist`
// once up front, because configs sharing one `dist` would otherwise wipe
// each other's output.
export default defineConfig([
  {
    entry: ['src/index.ts', 'src/generated/openapi.ts'],
    format: ['cjs', 'esm'],
    dts,
    splitting: false,
    sourcemap: true,
    clean: false,
  },
  {
    // Browser-safe entry: HAST parsing/sanitizing only. Bundling its deps
    // (VFile's browser build, hast-util-*) keeps Node built-ins out of the
    // Web bundle and leaves the root/openapi entries' externals unchanged.
    entry: ['src/html-sanitizer.ts'],
    format: ['cjs', 'esm'],
    dts,
    splitting: false,
    sourcemap: true,
    clean: false,
    platform: 'browser',
    noExternal: [/.*/],
  },
  {
    // Web-only build: one file per module so the bundler can drop what a
    // screen does not use, without the OpenAPI metadata it never reads.
    entry: browserEntries(),
    outDir: 'dist/browser',
    format: ['esm'],
    platform: 'browser',
    bundle: true,
    splitting: false,
    sourcemap: true,
    dts: false,
    clean: false,
    noExternal: [/^@hono\/zod-openapi$/],
    // The plugin that resolves externals runs first, so the shimmed package has
    // to be opted out of it for `browserPlugin` to see the import.
    esbuildPlugins: [browserPlugin],
  },
]);
