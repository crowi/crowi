import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import type { HeldPageAccessOperation } from '@/lib/page-access-operation-store';
import { operationStatusText } from './page-access-operation-recovery';

describe('operationStatusText', () => {
  const entry = { inFlight: false, outcome: { kind: 'running', operationId: 'o' } } as unknown as HeldPageAccessOperation;
  const ended = (state: 'applied' | 'failed') => ({ operationId: 'o', state, stage: null, done: null, total: null, code: null });

  it.each(['applied', 'failed'] as const)('does not say the result is unknown for the moment a %s change is still listed', (state) => {
    expect(operationStatusText(entry, ended(state))).toBe(m['edit.page_access.held_finished']());
  });
});
