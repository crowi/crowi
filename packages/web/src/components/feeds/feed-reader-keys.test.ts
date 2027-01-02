import { afterEach, describe, expect, it } from 'vitest';
import { hasOpenOverlay, type ReaderKeyState, readerKeyAction } from './feed-reader-keys';

const state: ReaderKeyState = {
  editable: false,
  composing: false,
  modifier: false,
  overlayOpen: false,
  focusInReader: true,
  pageOpen: true,
  shift: false,
  repeat: false,
  onControl: false,
};
const KEYS = ['Escape', 'n', 'j', 'k', ' ', 'm', 'v', 'c'];

afterEach(() => {
  document.body.innerHTML = '';
});

describe('readerKeyAction', () => {
  it.each([
    ['a form control or editable region', { editable: true }],
    ['an IME composition', { composing: true }],
    ['a modifier key', { modifier: true }],
    ['an open overlay', { overlayOpen: true }],
    ['focus outside the screen', { focusInReader: false }],
  ])('takes no key during %s', (_label, blocked) => {
    for (const key of KEYS) expect(readerKeyAction(key, { ...state, ...blocked })).toBeNull();
  });

  it.each([
    ['Escape', 'close'],
    ['n', 'next'],
    ['j', 'down'],
    ['k', 'up'],
    [' ', 'scroll'],
    ['m', 'unread'],
    ['v', 'openTab'],
    ['c', 'nextChange'],
    ['x', null],
  ])('maps %j to %s with a page open', (key, action) => {
    expect(readerKeyAction(key, state)).toBe(action);
  });

  it('with no page open: Space and n move on, Escape, k, m and v do nothing', () => {
    const closed = { ...state, pageOpen: false };

    expect(KEYS.map((key) => readerKeyAction(key, closed))).toEqual([null, 'next', 'down', null, 'next', null, null, null]);
  });

  it('leaves Space to a button or link and to Shift, and ignores a held m or v', () => {
    expect(readerKeyAction(' ', { ...state, onControl: true })).toBeNull();
    expect(readerKeyAction(' ', { ...state, shift: true })).toBeNull();
    expect(readerKeyAction('m', { ...state, repeat: true })).toBeNull();
    expect(readerKeyAction('v', { ...state, repeat: true })).toBeNull();
    expect(readerKeyAction('n', { ...state, repeat: true })).toBe('next');
  });
});

describe('hasOpenOverlay', () => {
  it.each(['dialog', 'alertdialog', 'menu'])('counts a shown role=%s with no other attribute', (role) => {
    document.body.innerHTML = `<div role="${role}"></div>`;

    expect(hasOpenOverlay()).toBe(true);
  });

  it('ignores a hidden one', () => {
    document.body.innerHTML = '<div hidden><div role="dialog"></div></div><div role="menu" style="display: none"></div>';

    expect(hasOpenOverlay()).toBe(false);
  });
});
