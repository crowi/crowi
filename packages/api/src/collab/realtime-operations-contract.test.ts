// The `server` project floors logging at `error`; the runtime's unavailable event is a `warn`, so this file admits
// `warn` before the logger resolves its floor, and restores the project default afterwards.
const ORIGINAL_LOG_LEVEL = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = 'warn';

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AUTHORIZATION_INVALIDATION_CHANNEL, createAuthorizationInvalidationRuntime } from 'src/service/page-access/realtime-invalidation';
import * as loggerSink from 'src/util/logger-sink';

/**
 * D-9: the operator contract of realtime revocation. The ja/en operations pages and the changeset state the same
 * procedure (stop every replica to upgrade, restart the api after Redis recovers, the 202 pending answer, the
 * durability and cross-replica sync limits, the recovery copy), and the runtime's own logs never carry a token, a
 * page body, the Redis URL or the error message text.
 */

const repoRoot = path.join(__dirname, '..', '..', '..', '..');
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), 'utf8');

afterAll(() => {
  if (ORIGINAL_LOG_LEVEL === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = ORIGINAL_LOG_LEVEL;
});

describe('realtime revocation operations contract (D-9, AC-23)', () => {
  const ja = read('apps/crowi-site/content/docs/ja/operations/realtime-collab.mdx');
  const en = read('apps/crowi-site/content/docs/en/operations/realtime-collab.mdx');
  const changeset = read('.changeset/rbac-realtime-revocation.md');

  describe('D-9: ja/en運用文書の停止/再起動/Redis復旧/同期制限とchangeset照合、ログcaptureのtoken/body/URL/err.message不在', () => {
    it.each([
      ['ja', ja],
      ['en', en],
    ])('the %s operations page states the stop-deploy, the Redis recovery, the pending answer and the sync limits', (_lang, doc) => {
      expect(doc).toMatch(/^---\ntitle: .+\ndescription: .+\n---/);
      expect(doc).toContain(AUTHORIZATION_INVALIDATION_CHANNEL);
      expect(doc).toContain('AUTHORIZATION_INVALIDATION_PENDING');
      expect(doc).toContain('202');
      expect(doc).toContain('authorization-invalidation-unavailable');
      expect(doc).toContain('15');
    });

    it('ja names every step', () => {
      expect(ja).toContain('すべての api レプリカを停止する');
      expect(ja).toContain('新しいバージョンの api を起動する');
      expect(ja).toContain('Redis を復旧させてから **api を再起動してください**');
      expect(ja).toContain('データベースに書き込み終わったという意味ではありません');
      expect(ja).toContain('操作したレプリカの外では即座には伝わりません');
      expect(ja).toContain('コピー・ダウンロード・破棄');
      expect(ja).toContain('ダウンロードか破棄をするまで再読み込みできません');
    });

    it('en names every step', () => {
      expect(en).toContain('Stop every api replica.');
      expect(en).toContain('Start the new version of the api.');
      expect(en).toContain('bring Redis back and **restart the api**');
      expect(en).toContain('not that it is written to the database');
      expect(en).toContain('do not reach editors outside the replica that handled them');
      expect(en).toContain('copied, downloaded or discarded');
      expect(en).toContain('cannot be reloaded until the text is downloaded or discarded');
    });

    it('ja and en carry the same sections', () => {
      const headings = (doc: string) => doc.split('\n').filter((line) => /^#{2,3} /.test(line)).length;
      expect(headings(ja)).toBe(headings(en));
    });

    it('the changeset carries the same operator facts in English', () => {
      expect(changeset).toMatch(/^---\n("@crowi\/[a-z-]+": (patch|minor|major)\n)+---\n/);
      for (const pkg of ['@crowi/api', '@crowi/web', '@crowi/api-contract']) expect(changeset).toContain(`"${pkg}"`);
      expect(changeset).toContain('stopping every api replica');
      expect(changeset).toContain(AUTHORIZATION_INVALIDATION_CHANNEL);
      expect(changeset).toContain('AUTHORIZATION_INVALIDATION_PENDING');
      expect(changeset).toContain('restore Redis and restart the api');
      expect(changeset).not.toMatch(/[぀-ヿ一-龯]/);
    });

    describe('the runtime logs carry no secret, body, URL or error text', () => {
      const SECRET_URL = 'redis://ops-user:hunter2-secret@10.20.30.40:6379/0';
      const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.secret-token-payload.signature';
      const BODY = 'confidential page body text';

      const capture = () => {
        const records: unknown[] = [];
        const write = jest.spyOn(loggerSink, 'write').mockImplementation((record) => void records.push(record));
        const consoleLines: unknown[][] = [];
        const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
          jest.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleLines.push(args)),
        );
        return {
          text: () => JSON.stringify({ records, consoleLines }),
          records,
          restore: () => {
            write.mockRestore();
            for (const spy of spies) spy.mockRestore();
          },
        };
      };

      const failingRedis = (behaviour: { subscribe: 'reject' | 'hang' | 'error-event' }) => {
        const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
        const client = {
          duplicate: () => client,
          on(event: string, handler: (...args: unknown[]) => void) {
            (handlers[event] ??= []).push(handler);
            return client;
          },
          connect: async () => {
            if (behaviour.subscribe === 'error-event')
              for (const handler of handlers.error ?? []) handler(new Error(`connect failed ${SECRET_URL} ${TOKEN} ${BODY}`));
          },
          subscribe: async () => {
            if (behaviour.subscribe === 'hang') return new Promise(() => undefined);
            throw new Error(`subscribe refused ${SECRET_URL} ${TOKEN} ${BODY}`);
          },
          unsubscribe: async () => undefined,
          publish: async () => {
            throw new Error(`publish failed ${SECRET_URL}`);
          },
          quit: async () => undefined,
        };
        return client;
      };

      it.each([['reject'], ['hang'], ['error-event']] as const)('an unready start (%s) logs the fixed event only', async (mode) => {
        const logs = capture();
        const runtime = createAuthorizationInvalidationRuntime(
          { redis: failingRedis({ subscribe: mode }) as never, redisUrl: SECRET_URL },
          { subscribeTimeoutMs: 50, tickMs: 60_000 },
        );
        try {
          runtime.register({ collab: null, presence: null });
          await runtime.start();
          expect(runtime.ready).toBe(false);
          await expect(runtime.publish({ kind: 'page', pageId: '0123456789abcdef01234567' })).rejects.toThrow();
          const text = logs.text();
          expect(text).toContain('authorization-invalidation-unavailable');
          for (const secret of ['hunter2-secret', 'ops-user', '10.20.30.40', 'redis://', TOKEN, BODY, 'subscribe refused', 'connect failed']) {
            expect(text).not.toContain(secret);
          }
        } finally {
          await runtime.shutdown();
          logs.restore();
        }
      });
    });
  });
});
