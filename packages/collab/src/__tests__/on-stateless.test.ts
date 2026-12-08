import type { onStatelessPayload } from '@hocuspocus/server';
import { createOnStateless } from '../hooks/on-stateless';

const run = async (payload: string, readOnly: boolean) => {
  const sendStateless = jest.fn();
  const executeSave = jest.fn();
  const bindConnection = jest.fn();
  const onStateless = createOnStateless({ saveFlow: { executeSave }, rechecker: { bindConnection } });
  await onStateless({ connection: { readOnly, sendStateless, context: {} }, documentName: 'page-1', document: {}, payload } as unknown as onStatelessPayload);
  return { sendStateless, executeSave, bindConnection };
};

describe('createOnStateless', () => {
  test("a readonly connection's save is refused before the save flow", async () => {
    const refused = await run(JSON.stringify({ kind: 'crowi:save' }), true);
    expect(refused.sendStateless.mock.calls.map(([sent]) => JSON.parse(sent))).toEqual([
      { kind: 'crowi:save-error', code: 'READONLY', message: 'connection is readonly' },
    ]);
    expect(refused.executeSave).not.toHaveBeenCalled();
    expect(refused.bindConnection).not.toHaveBeenCalled();

    for (const payload of ['not json', JSON.stringify({ kind: 'crowi:force-reload' })]) {
      const ignored = await run(payload, true);
      expect(ignored.sendStateless).not.toHaveBeenCalled();
      expect(ignored.executeSave).not.toHaveBeenCalled();
    }
  });
});
