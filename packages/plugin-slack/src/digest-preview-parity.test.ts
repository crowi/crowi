import { readFileSync } from 'node:fs';
import path from 'node:path';

import { SLACK_DIGEST_COPY } from './digest-copy';

// The web app does not depend on this plugin, so the sample message on its notification screen repeats the wording.
describe("the web app's sample digest", () => {
  it.each(['ja', 'en'] as const)('words the headline and the link like the %s message', (locale) => {
    const file = path.resolve(__dirname, `../../web/messages/${locale}.json`);
    const messages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;

    expect(messages['feeds.notify.preview.pages']).toBe(SLACK_DIGEST_COPY[locale].pages);
    expect(messages['feeds.notify.preview.read_all']).toBe(SLACK_DIGEST_COPY[locale].readAll);
  });
});
