// A test that forgets to inject a fake fetch must fail here rather than reach Discord.
globalThis.fetch = () => {
  throw new Error('network access is disabled in @crowi/plugin-discord tests');
};
