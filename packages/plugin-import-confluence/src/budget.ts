/** What a run keeps in memory, so that it stops before the process runs out. Charges come before what they pay for. */
import { ImportSourceFailureError } from '@crowi/import-contract';

export interface BudgetScope {
  charge(bytes: number): void;
  /** Gives back what this scope charged. Safe to call more than once. */
  close(): void;
}

export class RetainedBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  chargePersistent(bytes: number): void {
    this.take(bytes);
  }

  openScope(): BudgetScope {
    let held = 0;
    let open = true;
    return {
      charge: (bytes) => {
        if (!open) return;
        this.take(bytes);
        held += bytes;
      },
      close: () => {
        this.used -= held;
        held = 0;
        open = false;
      },
    };
  }

  private take(bytes: number): void {
    if (this.used + bytes > this.limit) throw new ImportSourceFailureError('import.source.result_limit');
    this.used += bytes;
  }
}
