// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { installRemoteAwarenessSanitizer, isAcceptedCursorColor } from './collab-awareness-sanitize';
import { userColor } from './collab-user-color';

describe('isAcceptedCursorColor', () => {
  it('accepts only the userColor shape and #rrggbb', () => {
    for (const color of [userColor('alice').color, userColor('').colorLight, 'hsl(0 0% 100%)', 'hsl(359 70% 55%)', '#00aaFF']) {
      expect(isAcceptedCursorColor(color)).toBe(true);
    }
    const rejected: unknown[] = [
      'red',
      '#fff',
      '#00aaff80',
      'hsl(360 70% 55%)',
      'hsl(10, 70%, 55%)',
      'hsl(10 70% 55%);position:fixed',
      '#00aaff;inset:0',
      '#00aaff\n',
      '',
      7,
      { toString: () => '#00aaff' },
      undefined,
    ];
    for (const color of rejected) expect(isAcceptedCursorColor(color)).toBe(false);
  });
});

describe('installRemoteAwarenessSanitizer', () => {
  it('replaces cursor colors outside the accepted shapes before later listeners', () => {
    const local = new Awareness(new Y.Doc());
    const remote = new Awareness(new Y.Doc());
    const dispose = installRemoteAwarenessSanitizer(local);
    const seen: unknown[] = [];
    local.on('change', () => {
      const state = local.getStates().get(remote.clientID);
      if (state) seen.push(structuredClone(state.user));
    });
    const publish = (user: unknown) => {
      remote.setLocalStateField('user', user);
      applyAwarenessUpdate(local, encodeAwarenessUpdate(remote, [remote.clientID]), 'remote');
    };

    local.setLocalStateField('user', { id: 'me', color: 'red', colorLight: 'red' });
    expect(local.getLocalState()?.user).toEqual({ id: 'me', color: 'red', colorLight: 'red' });

    publish({ id: 'alice', color: 'red;position:fixed;inset:0', colorLight: 7 });
    expect(seen.at(-1)).toEqual({ id: 'alice', ...userColor('alice') });

    publish({ id: 'alice', color: '#112233', colorLight: '#445566' });
    expect(seen.at(-1)).toEqual({ id: 'alice', color: '#112233', colorLight: '#445566' });

    publish({ id: { nested: true }, color: { toString: 'x' } });
    expect(seen.at(-1)).toMatchObject(userColor(''));

    publish('not an object');
    expect(seen.at(-1)).toBe('not an object');

    dispose();
    publish({ id: 'alice', color: 'red', colorLight: 'red' });
    expect(seen.at(-1)).toEqual({ id: 'alice', color: 'red', colorLight: 'red' });
    local.destroy();
    remote.destroy();
  });
});
