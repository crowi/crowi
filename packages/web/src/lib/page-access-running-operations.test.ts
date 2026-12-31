import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetOtherActorsRunningPageAccessOperations,
  followMoveHere,
  forgetRunningPageAccessOperation,
  isMoveFollowedHere,
  moveConcernsPath,
  pageAccessChangesOf,
  pageMovesOf,
  readRunningPageAccessOperations,
  rememberRunningPageAccessOperation,
  subscribeRunningPageAccessOperations,
} from './page-access-running-operations';

const mine = { actorId: 'u1', pageId: 'p1', pagePath: '/docs', operationId: 'op1' };
const theirs = { actorId: 'u2', pageId: 'p2', pagePath: '/their/plans', operationId: 'op2' };

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('running page access operations kept in the browser', () => {
  it('keeps, restores and drops records, without repeating one operation, and tells subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRunningPageAccessOperations(listener);
    rememberRunningPageAccessOperation(mine);
    rememberRunningPageAccessOperation(mine);
    expect(readRunningPageAccessOperations()).toEqual([mine]);
    // The same array until something changes, so a subscriber does not render forever.
    expect(readRunningPageAccessOperations()).toBe(readRunningPageAccessOperations());
    forgetRunningPageAccessOperation('op1');
    expect(readRunningPageAccessOperations()).toEqual([]);
    expect(window.localStorage.length).toBe(0);
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('removes another actor’s records on an account switch, and every record on a sign-out', () => {
    rememberRunningPageAccessOperation(mine);
    rememberRunningPageAccessOperation(theirs);
    forgetOtherActorsRunningPageAccessOperations('u1');
    expect(readRunningPageAccessOperations()).toEqual([mine]);
    expect(window.localStorage.getItem('crowi.pageAccess.runningOperations')).not.toContain('/their/plans');
    forgetOtherActorsRunningPageAccessOperations(null);
    expect(readRunningPageAccessOperations()).toEqual([]);
  });

  it('ignores a stored value it cannot read, and keeps nothing where storage is refused', () => {
    window.localStorage.setItem('crowi.pageAccess.runningOperations', '{broken');
    expect(readRunningPageAccessOperations()).toEqual([]);
    window.localStorage.setItem('crowi.pageAccess.runningOperations', JSON.stringify([{ actorId: 1 }, mine]));
    expect(readRunningPageAccessOperations()).toEqual([mine]);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readRunningPageAccessOperations()).toEqual([]);
    expect(() => rememberRunningPageAccessOperation(theirs)).not.toThrow();
  });

  it('reads a record without a kind as a policy change, and keeps a move apart from it', () => {
    const move = { actorId: 'u1', pageId: '', pagePath: '/docs/', toPath: '/archive', operationId: 'op3', kind: 'move' as const };
    window.localStorage.setItem('crowi.pageAccess.runningOperations', JSON.stringify([mine, move, { ...mine, kind: 'other', operationId: 'op4' }]));
    const all = readRunningPageAccessOperations();
    expect(pageAccessChangesOf(all)).toEqual([mine]);
    expect(pageMovesOf(all)).toEqual([move]);
  });

  it('matches a move by where it started or goes, a trailing slash aside except for the top page', () => {
    const move = { actorId: 'u1', pageId: '', pagePath: '/docs/', toPath: '/archive', operationId: 'op', kind: 'move' as const };
    for (const path of ['/docs', '/docs/', '/archive', '/archive/']) expect(moveConcernsPath(move, path)).toBe(true);
    for (const path of ['/', '/docs/child', '/arch']) expect(moveConcernsPath(move, path)).toBe(false);
    expect(moveConcernsPath({ ...move, pagePath: '/' }, '/')).toBe(true);
  });

  it('tells subscribers when a dialog starts and stops following a move', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRunningPageAccessOperations(listener);
    const release = followMoveHere('op-follow');
    expect(isMoveFollowedHere('op-follow')).toBe(true);
    release();
    release();
    expect(isMoveFollowedHere('op-follow')).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
