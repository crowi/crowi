import mongoose from 'mongoose';
import type { OAuthAuthorizationContextModel } from 'src/models/oauth-authorization-context';
import { CREDENTIAL_VAULT_MODEL_NAMES } from 'src/plugin/credential-vault-models';
import { crowi } from 'src/test/setup';

describe('OAuthAuthorizationContext model', () => {
  const ObjectId = mongoose.Types.ObjectId;
  let Context: OAuthAuthorizationContextModel;

  beforeAll(async () => {
    Context = crowi.model('OAuthAuthorizationContext');
    await Context.init();
  });

  const seed = (overrides: { expiresAt?: Date; consumedAt?: Date } = {}) => {
    const { handleHash } = Context.generateHandle();
    return Context.create({
      handleHash,
      bindingHash: Context.hashValue('binding'),
      userId: new ObjectId(),
      authVersion: 0,
      clientId: 'crowi-cli',
      redirectUri: 'http://127.0.0.1:1234/cb',
      scopes: ['pages:read'],
      codeChallenge: 'challenge',
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    });
  };

  it('finds only usable contexts and consumes each once', async () => {
    const { handle, handleHash } = Context.generateHandle();
    expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Context.hashValue(handle)).toBe(handleHash);

    const usable = await seed();
    const consumed = await seed({ consumedAt: new Date() });
    const expired = await seed({ expiresAt: new Date(Date.now() - 1000) });

    expect((await Context.findUsable(usable.handleHash))?._id).toEqual(usable._id);
    expect(await Context.findUsable(consumed.handleHash)).toBeNull();
    expect(await Context.findUsable(expired.handleHash)).toBeNull();

    expect((await Context.consume(usable._id))?.consumedAt).toBeInstanceOf(Date);
    expect(await Context.consume(usable._id)).toBeNull();
    expect(await Context.consume(expired._id)).toBeNull();

    const indexes = await Context.collection.indexes();
    expect(indexes.find((index) => index.name === 'oauthAuthContext_ttl')).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
    expect(CREDENTIAL_VAULT_MODEL_NAMES.has('OAuthAuthorizationContext')).toBe(true);
  });
});
