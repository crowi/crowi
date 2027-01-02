/**
 * Body for a synchronous inline `<script>` that runs before any chunk. zod probes
 * `new Function` once while building object schemas; a policy without
 * `'unsafe-eval'` reports that probe as a violation even though zod swallows the
 * throw. zod only does `globalThis.__zod_globalConfig ??= {}`, so an object put
 * there first becomes its config.
 */
export function zodJitlessScript(): string {
  return 'globalThis.__zod_globalConfig=Object.assign(globalThis.__zod_globalConfig||{},{jitless:true});';
}
