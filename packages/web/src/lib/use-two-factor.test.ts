import * as m from '@paraglide/messages.js';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import { act, createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  setup: vi.fn(),
  confirm: vi.fn(),
  acknowledge: vi.fn(),
  regenerate: vi.fn(),
  disable: vi.fn(),
  storeTokens: vi.fn(),
}));

vi.mock('./api-client', () => ({
  apiClient: {
    me: {
      'two-factor': {
        $delete: api.disable,
        setup: { $post: api.setup, confirm: { $post: api.confirm } },
        'backup-codes': { acknowledge: { $post: api.acknowledge }, regenerate: { $post: api.regenerate } },
      },
    },
  },
}));
vi.mock('./auth-token', () => ({ storeTokens: api.storeTokens }));

import { passkeyKeys } from './passkey-keys';
import { makeApiResponse } from './test-utils/mocks';
import { twoFactorKeys } from './two-factor-keys';
import {
  type TwoFactorError,
  useAcknowledgeBackupCodes,
  useConfirmTwoFactorSetup,
  useDisableTwoFactor,
  useRegenerateBackupCodes,
  useStartTwoFactorSetup,
} from './use-two-factor';

const CODES = { backupCodes: ['a'], backupCodesGeneratedAt: 'g', accessToken: 'at', refreshToken: 'rt', expiresIn: 60 };
const factor = { password: 'p', method: 'totp' as const, code: '123456' };

let client: QueryClient;
let invalidate: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  client = new QueryClient();
  invalidate = vi.spyOn(client, 'invalidateQueries');
});
afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
});

function render<T>(hook: () => T) {
  return renderHook(hook, { wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children) }).result;
}

type Operation = () => { run: (input: unknown) => Promise<unknown>; cancel: () => void; error: TwoFactorError | null };

// Each hook takes its own input type; the table only ever hands a hook its own.
function operation<Input>(hook: () => { run: (input: Input) => Promise<unknown>; cancel: () => void; error: TwoFactorError | null }) {
  return hook as unknown as Operation;
}

const operations = [
  ['setup', operation(useStartTwoFactorSetup), { password: 'p' }, api.setup, false, false],
  ['confirm', operation(useConfirmTwoFactorSetup), { code: '123456' }, api.confirm, true, true],
  ['acknowledge', operation(useAcknowledgeBackupCodes), { backupCodesGeneratedAt: 'g' }, api.acknowledge, false, true],
  ['regenerate', operation(useRegenerateBackupCodes), factor, api.regenerate, true, true],
  ['disable', operation(useDisableTwoFactor), factor, api.disable, false, true],
] as const;

describe.each(operations)('two-factor %s', (_name, useOperation, input, request, storesTokens, invalidates) => {
  const run = async (result: { current: ReturnType<Operation> }) => {
    let output: unknown;
    await act(async () => {
      output = await result.current.run(input);
    });
    return output;
  };

  it('sends the input once, keeps nothing in the MutationCache and applies the response', async () => {
    request.mockResolvedValue(makeApiResponse(200, CODES));
    const result = render(useOperation);

    expect(await run(result)).toEqual(CODES);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toEqual({ json: input });
    expect(api.storeTokens.mock.calls).toEqual(storesTokens ? [[CODES, 60]] : []);
    // Turning two-step verification on or off also changes what the passkey card says.
    expect(invalidate.mock.calls).toEqual(invalidates ? [[{ queryKey: twoFactorKeys.status() }], [{ queryKey: passkeyKeys.statuses() }]] : []);
    expect(client.getMutationCache().getAll()).toEqual([]);
  });

  it('reports a localized error carrying the code', async () => {
    request.mockResolvedValue(makeApiResponse(400, { error: { code: 'TWO_FACTOR_CODE_INVALID', message: 'no' } }));
    const result = render(useOperation);

    expect(await run(result)).toBeUndefined();
    expect(result.current.error?.code).toBe('TWO_FACTOR_CODE_INVALID');
    expect(result.current.error?.message).toBe(m['errors.two_factor_code_invalid']());
    expect(api.storeTokens).not.toHaveBeenCalled();
    expect(client.getMutationCache().getAll()).toEqual([]);
  });

  it('fails at once while offline and is not replayed', async () => {
    onlineManager.setOnline(false);
    request.mockRejectedValue(new TypeError('Failed to fetch'));
    const result = render(useOperation);

    expect(await run(result)).toBeUndefined();
    expect(result.current.error?.message).toBe(m['auth.common.server_error']());
    await act(async () => onlineManager.setOnline(true));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('drops a response that arrives after cancel', async () => {
    let respond: (value: unknown) => void = () => {};
    request.mockReturnValue(new Promise((resolve) => (respond = resolve)));
    const result = render(useOperation);

    let output: Promise<unknown> = Promise.resolve();
    act(() => {
      output = result.current.run(input);
    });
    act(() => result.current.cancel());
    await act(async () => respond(makeApiResponse(200, CODES)));

    expect(await output).toBeUndefined();
    expect(api.storeTokens).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
  });
});
