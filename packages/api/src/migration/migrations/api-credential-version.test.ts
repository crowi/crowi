import crypto from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';

import { authorizeThroughContext } from 'src/test/oauth-authorize-helpers';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { MigrationRegistry } from '../registry';
import { runBootMigrations } from '../run-boot-migrations';
import { MigrationRunner } from '../runner';
import { apiCredentialVersion } from './api-credential-version';
import { allMigrations } from './index';

const PLAIN = ['users', 'personalaccesstokens', 'oauthrefreshtokens', 'oauthauthorizationcodes'] as const;
const DEVICE = 'oauthdevicecodes';

describe('migration/api-credential-version', () => {
  const { ObjectId } = mongoose.Types;
  const rows = (name: string) => mongoose.connection.collection(name);

  const clear = async () => {
    for (const name of [...PLAIN, DEVICE]) await rows(name).deleteMany({});
    await crowi.model('MigrationApplication').deleteMany({ migrationId: 'api-credential-version' });
  };
  beforeEach(clear);
  afterAll(clear);

  const insert = async (name: string, extra: Record<string, unknown> = {}) => {
    const _id = new ObjectId();
    const unique = _id.toHexString();
    await rows(name).insertOne({
      _id,
      email: `${unique}@example.com`,
      username: `u${unique}`,
      tokenHash: unique,
      codeHash: unique,
      deviceCodeHash: unique,
      userCode: unique,
      ...extra,
    });
    return _id;
  };
  const versionOf = async (name: string, _id: mongoose.Types.ObjectId) => (await rows(name).findOne({ _id }))?.apiCredentialVersion;
  const isPending = () => new MigrationRunner(crowi).isPending(apiCredentialVersion);

  it('is a blocking 2.4 preflight migration registered in the barrel', () => {
    expect(apiCredentialVersion).toMatchObject({ layer: 'preflight', severity: 'blocking', fromVersion: '2.4', toVersion: '2.4' });
    expect(allMigrations).toContain(apiCredentialVersion);
  });

  it('stamps 1 on rows without a version, leaves other rows and unapproved device codes alone, and is idempotent', async () => {
    const missing = await Promise.all(PLAIN.map(async (name) => ({ name, _id: await insert(name) })));
    const raised = await insert('users', { apiCredentialVersion: 5 });
    const approved = await insert(DEVICE, { status: 'approved' });
    const pending = await insert(DEVICE, { status: 'pending' });
    const denied = await insert(DEVICE, { status: 'denied' });

    const outcome = await new MigrationRunner(crowi).apply(apiCredentialVersion);

    expect(outcome.result).toBe('applied');
    for (const { name, _id } of missing) expect(await versionOf(name, _id)).toBe(1);
    expect(await versionOf(DEVICE, approved)).toBe(1);
    expect(await versionOf('users', raised)).toBe(5);
    for (const _id of [pending, denied]) expect(await versionOf(DEVICE, _id)).toBeUndefined();

    // The second run finds nothing pending, so no stage runs.
    expect((await new MigrationRunner(crowi).apply(apiCredentialVersion)).stats).toEqual({});
  });

  it.each([...PLAIN, DEVICE])('is pending while only %s has a row without a version', async (name) => {
    for (const other of PLAIN) await insert(other, { apiCredentialVersion: 1 });
    await insert(DEVICE, { status: 'approved', apiCredentialVersion: 1 });
    await insert(DEVICE, { status: 'pending' });
    await insert(DEVICE, { status: 'denied' });
    expect(await isPending()).toBe(false);

    await insert(name, name === DEVICE ? { status: 'approved' } : {});
    expect(await isPending()).toBe(true);
  });

  it('stays clean after normal operations, so the next boot is not refused', async () => {
    await new MigrationRunner(crowi).apply(apiCredentialVersion);
    const { accessToken } = await createTestUser({ name: 'Mig User', username: 'mig-credential', email: 'mig-credential@example.com' });
    const post = (path: string, body: Record<string, unknown>) => request(app).post(path).set('Authorization', `Bearer ${accessToken}`).send(body);

    expect((await post('/api/me/access-tokens', { name: 'cli', scopes: ['pages:read'] })).status).toBe(201);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const redirect = 'http://127.0.0.1:51234/callback';
    const authorized = await authorizeThroughContext(app, accessToken, {
      client_id: 'crowi-cli',
      redirect_uri: redirect,
      scope: 'pages:read',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    expect(authorized.status).toBe(200);
    const issued = await request(app)
      .post('/api/oauth/token')
      .send({
        grant_type: 'authorization_code',
        code: new URL(authorized.body.redirectUri).searchParams.get('code'),
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id: 'crowi-cli',
      });
    expect(issued.status).toBe(200);
    expect(
      (await request(app).post('/api/oauth/token').send({ grant_type: 'refresh_token', refresh_token: issued.body.refresh_token, client_id: 'crowi-cli' }))
        .status,
    ).toBe(200);

    for (const action of [null, 'deny']) {
      const device = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      if (action) expect((await post('/api/oauth/device/verify', { user_code: device.body.user_code, action })).status).toBe(200);
    }

    expect(await isPending()).toBe(false);
    await expect(runBootMigrations(crowi, { registry: new MigrationRegistry([apiCredentialVersion]), policy: 'block' })).resolves.toBeDefined();
  });
});
