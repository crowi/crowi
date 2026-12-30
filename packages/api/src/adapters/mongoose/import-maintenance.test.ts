import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { closeImportPageWriteBoundary, readImportTargetIdentification } from 'src/adapters/mongoose/import-maintenance';
import Crowi from 'src/crowi';
import { getPageWriteBoundaryMode, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { getActivationSnapshot, setActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { crowi, MONGO_URI, ROOT_DIR } from 'src/test/setup';

const NOT_READY = { code: 'target-not-ready', reason: 'activation' };

describe('import maintenance adapter', () => {
  describe('closing the Page write boundary (AC-9)', () => {
    let original: ReturnType<typeof getActivationSnapshot>;
    const arm = (target: Crowi, modelAuthority: boolean) =>
      setActivationSnapshot(target, { ...original, arms: { ...original.arms, 'model-authority': modelAuthority } });

    beforeAll(() => {
      original = getActivationSnapshot(crowi);
    });
    afterEach(() => {
      setActivationSnapshot(crowi, original);
      setPageWriteBoundaryMode(crowi, 'compatibility');
    });

    it('closes the boundary and leaves it closed under the model authority', () => {
      arm(crowi, true);
      closeImportPageWriteBoundary(crowi);
      expect(getPageWriteBoundaryMode(crowi)).toBe('closed');
    });

    it.each(['compatibility', 'closed'] as const)('refuses without the model authority and keeps the %s mode', (mode) => {
      setPageWriteBoundaryMode(crowi, mode);
      arm(crowi, false);
      expect(() => closeImportPageWriteBoundary(crowi)).toThrow(expect.objectContaining(NOT_READY));
      expect(getPageWriteBoundaryMode(crowi)).toBe(mode);
    });

    it('refuses when the snapshot was not loaded or no boundary is installed', () => {
      const bare = new Crowi(ROOT_DIR, { ...process.env, MONGO_URI });
      expect(() => closeImportPageWriteBoundary(bare)).toThrow(expect.objectContaining(NOT_READY));
      arm(bare, true);
      expect(() => closeImportPageWriteBoundary(bare)).toThrow(expect.objectContaining(NOT_READY));
    });
  });

  describe('identifying the target (AC-10)', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-target-'));
      await writeFile(path.join(dir, 'crowi.config.json'), JSON.stringify({ storage: { driver: 's3' } }));
    });
    afterAll(() => rm(dir, { recursive: true, force: true }));

    it.each([
      ['mongodb://someone:s3cret-pw@db.example.test:27017/wiki?authSource=admin', 'wiki'],
      ['mongodb://someone:s3cret-pw@db-a.example.test:27017,db-b.example.test:27017/replica-wiki?replicaSet=rs0', 'replica-wiki'],
      ['mongodb://someone:s3cret-pw@db.example.test:27017', 'test'],
    ])('reads three values from %s without connecting', async (uri, databaseName) => {
      const connect = jest.spyOn(mongoose.mongo.MongoClient.prototype, 'connect');
      const identification = await readImportTargetIdentification({ rootDir: ROOT_DIR, projectDir: dir, env: { ...process.env, MONGO_URI: uri } });
      expect(identification).toEqual({ projectDir: await realpath(dir), databaseName, storageDriver: 's3' });
      expect(JSON.stringify(identification)).not.toMatch(/s3cret|example\.test|someone/);
      expect(connect).not.toHaveBeenCalled();
    });

    it('fails with a fixed reason that carries nothing of the URI', async () => {
      const env = { ...process.env, MONGO_URI: 'mongodb://someone:s3cret-pw@' };
      await expect(readImportTargetIdentification({ rootDir: ROOT_DIR, projectDir: dir, env })).rejects.toMatchObject({
        code: 'target-not-ready',
        message: expect.not.stringContaining('s3cret'),
      });
    });
  });
});
