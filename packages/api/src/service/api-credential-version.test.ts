import { Types } from 'mongoose';
import request from 'supertest';

import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';

import { raiseApiCredentialVersion } from './api-credential-version';

describe('raiseApiCredentialVersion', () => {
  const User = () => crowi.model('User');
  const seed = async (tag: string) => (await createTestUser({ name: `Raise ${tag}`, username: `raise-${tag}`, email: `raise-${tag}@example.com` })).user;
  const storedVersion = async (id: Types.ObjectId) => (await User().collection.findOne({ _id: id }))?.apiCredentialVersion;

  it('moves a newly created user from 1 to 2 and ends the credentials issued before', async () => {
    const user = await seed('fresh');
    expect(user.apiCredentialVersion).toBe(1);
    const Pat = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = Pat.generateToken();
    await Pat.create({ tokenHash, userId: user._id, name: 'raise', scopes: ['profile:read'], apiCredentialVersion: 1 });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['profile:read'], clientId: 'crowi-cli' });
    const statusFor = async (token: string) => (await request(app).get('/api/me').set('Authorization', `Bearer ${token}`)).status;
    for (const token of [pat, oauth]) expect(await statusFor(token)).toBe(200);

    expect(await raiseApiCredentialVersion(crowi, user._id)).toBe(2);

    for (const token of [pat, oauth]) expect(await statusFor(token)).toBe(401);
  });

  it('counts a row without the field as 1', async () => {
    const user = await seed('legacy');
    await User().collection.updateOne({ _id: user._id }, { $unset: { apiCredentialVersion: '' } });

    expect(await raiseApiCredentialVersion(crowi, user._id)).toBe(2);
    expect(await storedVersion(user._id)).toBe(2);
  });

  it('applies both of two concurrent raises', async () => {
    const user = await seed('concurrent');
    await Promise.all([raiseApiCredentialVersion(crowi, user._id), raiseApiCredentialVersion(crowi, user._id.toString())]);
    expect(await storedVersion(user._id)).toBe(3);
  });

  it('answers null for an unknown user', async () => {
    expect(await raiseApiCredentialVersion(crowi, new Types.ObjectId())).toBeNull();
  });
});
