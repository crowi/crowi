import { ImportBundleError } from './errors';
import { IMPORT_LIMITS, IndexBudget, indexEntryCharge } from './limits';
import type { ImportRecord } from './schemas';

/**
 * Stream order of revisions and links, shared by the writer and the file check.
 * Revisions are contiguous per page with dense ordinals and one current
 * revision; a revision's links follow it, ascending and without overlap. Other
 * kinds are not constrained.
 */
export class BundleOrderTracker {
  private readonly seenPages = new Set<string>();
  private page: string | null = null;
  private nextOrdinal = 0;
  private currents = 0;
  private revision: string | null = null;
  private linkEnd = 0;

  constructor(private readonly budget: IndexBudget = new IndexBudget(IMPORT_LIMITS.indexBudgetBytes)) {}

  accept(record: ImportRecord): void {
    if (record.kind === 'revision') {
      if (record.page !== this.page) {
        this.finish();
        if (this.seenPages.has(record.page)) throw new ImportBundleError('import.revision.order', { ref: record.ref });
        this.budget.charge(indexEntryCharge(record.page));
        this.seenPages.add(record.page);
        this.page = record.page;
        this.nextOrdinal = 0;
        this.currents = 0;
      }
      if (record.ordinal !== this.nextOrdinal) throw new ImportBundleError('import.revision.order', { ref: record.ref });
      this.nextOrdinal += 1;
      if (record.current) this.currents += 1;
      if (this.currents > 1) throw new ImportBundleError('import.revision.order', { ref: record.ref });
      this.revision = record.ref;
      this.linkEnd = 0;
    } else if (record.kind === 'link') {
      const { start, end } = record.location;
      if (record.revision !== this.revision || start < this.linkEnd || start >= end) {
        throw new ImportBundleError('import.link.order', { ref: record.ref });
      }
      this.linkEnd = end;
    }
  }

  /** Completes the last page group. Safe to call again. */
  finish(): void {
    if (this.page === null) return;
    const page = this.page;
    this.page = null;
    if (this.currents !== 1) throw new ImportBundleError('import.revision.order', { ref: page as `page/${string}` });
  }
}
