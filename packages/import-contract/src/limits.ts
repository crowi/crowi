import { ImportBundleError } from './errors';

const KIB = 1024;
const MIB = 1024 * KIB;

export const IMPORT_LIMITS = Object.freeze({
  manifestBytes: 4 * MIB,
  lineBytes: 10 * MIB,
  bodyBytes: 8 * MIB,
  blobBytes: 50 * MIB,
  refFieldBytes: 1024,
  pathSegmentBytes: 255,
  pathBytes: 1024,
  selectionBytes: 64 * KIB,
  checkpointStateBytes: 64 * KIB,
  checkpointFileBytes: 5 * MIB,
  diagnosticMessageBytes: 4 * KIB,
  jsonDepth: 64,
  jsonNodes: 32_768,
  manifestJsonNodes: 524_288,
  indexBudgetBytes: 64 * MIB,
  ioChunkBytes: 64 * KIB,
} as const);

export type ImportLimits = typeof IMPORT_LIMITS;

/**
 * Index budget of the whole-bundle check. It is larger than `IMPORT_LIMITS.indexBudgetBytes` (the writer's own page set
 * and what a plugin is told) because the validator keeps an entry for every record of a whole wiki.
 */
export const VALIDATION_INDEX_BUDGET_BYTES = 512 * MIB;

/**
 * Conservative accounting of what a compact index retains, so a run stops with
 * an error before the process runs out of memory. Callers charge before adding.
 */
export class IndexBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  charge(bytes: number): void {
    if (this.used + bytes > this.limit) throw new ImportBundleError('import.bound.exceeded', { limit: this.limit });
    this.used += bytes;
  }
}

export function indexEntryCharge(...keys: string[]): number {
  return keys.reduce((sum, key) => sum + 2 * Buffer.byteLength(key, 'utf8'), 128);
}
