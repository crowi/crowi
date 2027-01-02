import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { plugin } from './index';

const readRunnerJson = (file: string) => JSON.parse(readFileSync(resolve(__dirname, '../../../apps/crowi-runner', file), 'utf8'));

describe('reference runner registration', () => {
  it('depends on the plugin and lists it in crowi.config.json', () => {
    expect(readRunnerJson('package.json').dependencies).toHaveProperty([plugin.name]);
    expect(readRunnerJson('crowi.config.json').plugins).toContain(plugin.name);
  });
});
