import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { lineageSurvives, serverClocks } from './lineage';

const OWN = 1;
const clocks = (...entries: [number, number][]) => new Map(entries);

describe('lineageSurvives', () => {
  it('holds when the server has every known client at the same or a later clock', () => {
    expect(lineageSurvives(clocks([2, 5], [3, 1]), clocks([2, 5], [3, 4], [4, 1]), OWN)).toBe(true);
  });

  it('fails when a known client is missing or behind', () => {
    expect(lineageSurvives(clocks([2, 5]), clocks([3, 9]), OWN)).toBe(false);
    expect(lineageSurvives(clocks([2, 5]), clocks([2, 4]), OWN)).toBe(false);
  });

  it('with nothing known, holds only for an empty server or one that has this client', () => {
    expect(lineageSurvives(clocks(), clocks(), OWN)).toBe(true);
    expect(lineageSurvives(clocks(), clocks([OWN, 2]), OWN)).toBe(true);
    expect(lineageSurvives(clocks(), clocks([2, 3]), OWN)).toBe(false);
  });
});

describe('serverClocks', () => {
  it('leaves out the own client', () => {
    const doc = new Y.Doc();
    const remote = new Y.Doc();
    remote.getText('content').insert(0, 'ab');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    doc.getText('content').insert(0, 'c');

    expect(serverClocks(doc, doc.clientID)).toEqual(new Map([[remote.clientID, 2]]));
    expect(serverClocks(doc).has(doc.clientID)).toBe(true);
  });
});
