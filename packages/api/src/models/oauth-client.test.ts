import { Types } from 'mongoose';
import { crowi } from 'src/test/setup';
import type { OAuthClientModel } from 'src/models/oauth-client';

/**
 * RFC-0010 Phase 3 — OAuthClient unit tests.
 */
describe('OAuthClient', () => {
  let OAuthClient: OAuthClientModel;

  beforeAll(() => {
    OAuthClient = crowi.model('OAuthClient');
  });

  beforeEach(async () => {
    await OAuthClient.deleteMany({});
  });

  it('persists a public client and finds it by clientId', async () => {
    await OAuthClient.create({
      clientId: 'test-cli',
      name: 'Test CLI',
      type: 'public',
      secretHash: null,
      redirectUris: ['http://127.0.0.1', 'http://localhost'],
      allowedScopes: ['pages:read', 'pages:write'],
      firstParty: true,
      trusted: false,
      source: 'seeded',
      status: 'active',
    });

    const found = await OAuthClient.findByClientId('test-cli');
    expect(found).not.toBeNull();
    expect(found?.type).toBe('public');
    expect(found?.secretHash).toBeNull();
    expect(found?.redirectUris).toEqual(['http://127.0.0.1', 'http://localhost']);
    expect(found?.allowedScopes).toContain('pages:write');
  });

  it('returns null for an unknown clientId', async () => {
    expect(await OAuthClient.findByClientId('nope')).toBeNull();
  });

  it('supports confidential clients with a secretHash', async () => {
    await OAuthClient.create({
      clientId: 'confidential-app',
      name: 'App',
      type: 'confidential',
      secretHash: 'deadbeef',
      redirectUris: ['https://app.example/cb'],
      allowedScopes: ['pages:read'],
      firstParty: false,
      trusted: false,
      source: 'seeded',
      status: 'active',
    });
    const found = await OAuthClient.findByClientId('confidential-app');
    expect(found?.type).toBe('confidential');
    expect(found?.secretHash).toBe('deadbeef');
  });

  const CIMD = 'https://chatgpt.com/oauth/client.json';
  const snapshot = (clientName: string, redirectUris: string[]) => ({ clientName, redirectUris, fetchedAt: new Date() });
  const cimdRow = (extra: Record<string, unknown> = {}) => ({
    clientId: CIMD,
    name: CIMD,
    type: 'public' as const,
    allowedScopes: ['pages:read'],
    source: 'cimd' as const,
    status: 'pending' as const,
    lastMetadata: snapshot('ChatGPT', ['https://chatgpt.com/cb']),
    ...extra,
  });
  const reset = async (extra: Record<string, unknown> = {}) => {
    await OAuthClient.deleteMany({});
    await OAuthClient.create(cimdRow(extra));
  };
  const stored = async () => (await OAuthClient.findByClientId(CIMD))?.toObject();

  it('requires source and status and keeps cimd rows public and untrusted', async () => {
    const base = { clientId: 'x', name: 'x', type: 'public' as const };
    await expect(OAuthClient.create({ ...base, status: 'active' })).rejects.toThrow(/source/);
    await expect(OAuthClient.create({ ...base, source: 'seeded' })).rejects.toThrow(/status/);
    for (const bad of [{ trusted: true }, { firstParty: true }, { type: 'confidential' }, { secretHash: 'abc' }]) {
      await expect(OAuthClient.create(cimdRow(bad))).rejects.toThrow(/external OAuth client/);
    }
    expect(await OAuthClient.countDocuments({})).toBe(0);

    await reset();
    const row = await OAuthClient.findByClientId(CIMD);
    row?.set({ trusted: true });
    await expect(row?.save()).rejects.toThrow(/external OAuth client/);
  });

  it('lifecycle operations apply only from their prior state', async () => {
    const admin = new Types.ObjectId();

    await reset();
    expect((await OAuthClient.approveCimdClient(CIMD, admin)).ok).toBe(true);
    expect(await stored()).toMatchObject({ status: 'active', approvedName: 'ChatGPT', approvedRedirectUris: ['https://chatgpt.com/cb'], approvedBy: admin });
    expect((await stored())?.approvedAt).toBeInstanceOf(Date);
    expect(await OAuthClient.approveCimdClient(CIMD, admin)).toEqual({ ok: false, reason: 'wrong_state' });
    expect((await OAuthClient.returnCimdClientToPending(CIMD)).ok).toBe(true);
    expect(await OAuthClient.returnCimdClientToPending(CIMD)).toEqual({ ok: false, reason: 'wrong_state' });
    expect((await OAuthClient.revokeCimdClient(CIMD, admin)).ok).toBe(true);
    expect(await stored()).toMatchObject({ status: 'revoked', revokedBy: admin });
    expect((await stored())?.revokedAt).toBeInstanceOf(Date);
    for (const op of [
      () => OAuthClient.approveCimdClient(CIMD, admin),
      () => OAuthClient.revokeCimdClient(CIMD, admin),
      () => OAuthClient.returnCimdClientToPending(CIMD),
    ]) {
      expect(await op()).toEqual({ ok: false, reason: 'wrong_state' });
    }
    expect((await stored())?.status).toBe('revoked');

    await reset({ lastMetadata: null });
    expect(await OAuthClient.approveCimdClient(CIMD, admin)).toEqual({ ok: false, reason: 'wrong_state' });
    await reset({ status: 'active' });
    expect((await OAuthClient.revokeCimdClient(CIMD, admin)).ok).toBe(true);

    await OAuthClient.create({ clientId: 'crowi-cli', name: 'CLI', type: 'public', source: 'seeded', status: 'active' });
    for (const clientId of ['crowi-cli', 'https://nowhere.example/client.json']) {
      expect(await OAuthClient.approveCimdClient(clientId, admin)).toEqual({ ok: false, reason: 'not_found' });
      expect(await OAuthClient.revokeCimdClient(clientId, admin)).toEqual({ ok: false, reason: 'not_found' });
      expect(await OAuthClient.returnCimdClientToPending(clientId)).toEqual({ ok: false, reason: 'not_found' });
    }
    expect((await OAuthClient.findByClientId('crowi-cli'))?.status).toBe('active');

    // Concurrent transitions from the same prior state: exactly one lands.
    await reset();
    const approvals = await Promise.all([OAuthClient.approveCimdClient(CIMD, admin), OAuthClient.approveCimdClient(CIMD, admin)]);
    expect(approvals.map((r) => r.ok).sort()).toEqual([false, true]);
    const returns = await Promise.all([OAuthClient.returnCimdClientToPending(CIMD), OAuthClient.returnCimdClientToPending(CIMD)]);
    expect(returns.map((r) => r.ok).sort()).toEqual([false, true]);

    // Approve and revoke in either order end revoked.
    for (const order of ['approve-first', 'revoke-first']) {
      await reset();
      const approve = () => OAuthClient.approveCimdClient(CIMD, admin);
      const revoke = () => OAuthClient.revokeCimdClient(CIMD, admin);
      const [first, second] = order === 'approve-first' ? [approve, revoke] : [revoke, approve];
      await first();
      await second();
      expect((await stored())?.status).toBe('revoked');
      await reset();
      await Promise.all([first(), second()]);
      expect((await stored())?.status).toBe('revoked');
    }
  });

  it('returning to pending keeps the snapshot and re-approval replaces it', async () => {
    const admin = new Types.ObjectId();
    await reset();
    await OAuthClient.approveCimdClient(CIMD, admin);
    const approvedAt = (await stored())?.approvedAt;
    await OAuthClient.returnCimdClientToPending(CIMD);
    expect(await stored()).toMatchObject({
      status: 'pending',
      approvedName: 'ChatGPT',
      approvedRedirectUris: ['https://chatgpt.com/cb'],
      approvedBy: admin,
      approvedAt,
    });

    await OAuthClient.updateOne({ clientId: CIMD }, { $set: { lastMetadata: snapshot('ChatGPT 2', ['https://chatgpt.com/cb2']) } });
    expect((await OAuthClient.approveCimdClient(CIMD, admin)).ok).toBe(true);
    expect(await stored()).toMatchObject({ approvedName: 'ChatGPT 2', approvedRedirectUris: ['https://chatgpt.com/cb2'] });
  });

  it('lists well-formed client rows for the inventory', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const row = (clientId: string, source: unknown, status: unknown, createdAt: Date) => ({ clientId, name: clientId, source, status, createdAt });
    await OAuthClient.collection.insertMany([
      row('https://old.example.com/c', 'cimd', 'active', at(1)),
      row('https://new.example.com/c', 'cimd', 'pending', at(3)),
      row('https://gone.example.com/c', 'cimd', 'revoked', at(2)),
      row('seed-old', 'seeded', 'active', at(0)),
      row('seed-new', 'seeded', 'active', at(4)),
      row('https://archived.example.com/c', 'cimd', 'archived', at(5)),
      row('no-source', undefined, 'active', at(6)),
    ]);

    const ids = async (limit: number) => (await OAuthClient.listForInventory(limit)).map((doc) => doc.clientId);
    expect(await ids(10)).toEqual(['seed-new', 'seed-old', 'https://new.example.com/c', 'https://gone.example.com/c', 'https://old.example.com/c']);
    expect(await ids(3)).toEqual(['seed-new', 'seed-old', 'https://new.example.com/c']);
  });
});
