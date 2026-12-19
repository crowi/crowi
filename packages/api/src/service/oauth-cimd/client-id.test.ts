import chatgpt from './__fixtures__/chatgpt-client-metadata.json';
import claudeAi from './__fixtures__/claude-ai-client-metadata.json';
import { CIMD_CLIENT_ID_MAX_BYTES, parseCimdClientId } from './client-id';

const ofBytes = (bytes: number) => {
  const base = 'https://claude.ai/';
  return base + 'a'.repeat(bytes - base.length);
};

describe('parseCimdClientId', () => {
  it('accepts only exact https metadata URLs on a named host', () => {
    for (const raw of [chatgpt.client_id, claudeAi.client_id, 'https://chatgpt.com/oauth/abc123/client.json', ofBytes(CIMD_CLIENT_ID_MAX_BYTES)]) {
      expect([raw, parseCimdClientId(raw)?.clientId]).toEqual([raw, raw]);
    }
    expect(parseCimdClientId(claudeAi.client_id)?.host).toBe('claude.ai');

    const refused = [
      'crowi-cli',
      'http://claude.ai/client.json',
      'https://claude.ai:443/client.json',
      'https://claude.ai:8443/client.json',
      'https://Claude.ai/client.json',
      'https://claude.ai/a/./client.json',
      'https://claude.ai/client.json?x=1',
      'https://claude.ai/client.json?',
      'https://claude.ai/client.json#x',
      'https://claude.ai/client.json#',
      'https://user@claude.ai/client.json',
      'https://203.0.114.5/client.json',
      'https://[2606:4700::1111]/client.json',
      'https://claude.ai/',
      ofBytes(CIMD_CLIENT_ID_MAX_BYTES + 1),
    ];
    for (const raw of refused) {
      expect([raw, parseCimdClientId(raw)]).toEqual([raw, null]);
    }
  });
});
