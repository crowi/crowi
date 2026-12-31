import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetOtherActorsRunningPageAccessOperations,
  forgetRunningPageAccessOperation,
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
});
