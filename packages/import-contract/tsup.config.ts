import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  platform: 'node',
  dts: true,
  splitting: false,
  shims: true,
  sourcemap: true,
  clean: true,
});
