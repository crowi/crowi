// Builds the iOS app's editor script: pnpm --filter @crowi/web build:ios-editor
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { findForbiddenModules } from './bundle-guard';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here('.'),
  publicDir: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [
    {
      name: 'crowi-ios-editor-bundle-guard',
      generateBundle() {
        const forbidden = findForbiddenModules(this.getModuleIds());
        if (forbidden.length > 0) this.error(`modules that must not be in the iOS editor script:\n${forbidden.join('\n')}`);
      },
    },
  ],
  build: {
    outDir: here('../../../apps/apple/Crowi.swiftpm/Sources/CrowiApp/Resources'),
    // The directory holds the app's other resources.
    emptyOutDir: false,
    target: 'safari17',
    lib: { entry: here('main.ts'), formats: ['iife'], name: 'CrowiEditorBundle', fileName: () => 'collab-editor.bundle' },
  },
});
