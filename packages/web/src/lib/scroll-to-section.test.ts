import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerScrollTarget, SCROLL_TARGETS, scrollTargetRef, scrollToSection, scrollToSectionWhenReady } from './scroll-to-section';

function heading(label: string): HTMLElement {
  const el = document.createElement('h2');
  el.textContent = label;
  Object.defineProperty(el, 'scrollIntoView', { configurable: true, value: vi.fn() });
  return el;
}

/**
 * RFC-0026 §13 C-1 — application section shortcuts reach the heading the
 * application registered, never whatever element owns the alias as a DOM
 * id. A page body can render a heading named `comments-heading`.
 */
describe('scroll-to-section registry', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('scrolls to and focuses the registered heading', () => {
    const target = heading('comments');
    document.body.appendChild(target);
    cleanups.push(registerScrollTarget(SCROLL_TARGETS.COMMENTS, target));
    const focus = vi.spyOn(target, 'focus');

    scrollToSection(SCROLL_TARGETS.COMMENTS);

    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('ignores a body heading carrying the alias as its id and goes to the registered heading', () => {
    const bodyHeading = heading('body');
    bodyHeading.id = SCROLL_TARGETS.COMMENTS;
    document.body.appendChild(bodyHeading);
    const target = heading('comments');
    document.body.appendChild(target);
    cleanups.push(registerScrollTarget(SCROLL_TARGETS.COMMENTS, target));

    scrollToSection(SCROLL_TARGETS.COMMENTS);

    expect(target.scrollIntoView).toHaveBeenCalled();
    expect(bodyHeading.scrollIntoView).not.toHaveBeenCalled();
  });

  it('does nothing when no heading is registered, even if a body heading has the alias id', () => {
    const bodyHeading = heading('body');
    bodyHeading.id = SCROLL_TARGETS.BACKLINKS;
    document.body.appendChild(bodyHeading);

    scrollToSection(SCROLL_TARGETS.BACKLINKS);

    expect(bodyHeading.scrollIntoView).not.toHaveBeenCalled();
  });

  it('waits for a heading that mounts after the request (deep link before the section renders)', () => {
    scrollToSectionWhenReady(SCROLL_TARGETS.COMMENTS);
    const target = heading('late');
    document.body.appendChild(target);
    cleanups.push(registerScrollTarget(SCROLL_TARGETS.COMMENTS, target));
    // The registry is not a DOM mutation; the next mutation retries.
    document.body.appendChild(document.createElement('div'));
    return Promise.resolve().then(() => {
      expect(target.scrollIntoView).toHaveBeenCalled();
    });
  });

  it('unregistering removes the entry', () => {
    const target = heading('comments');
    document.body.appendChild(target);
    const unregister = registerScrollTarget(SCROLL_TARGETS.COMMENTS, target);
    unregister();

    scrollToSection(SCROLL_TARGETS.COMMENTS);

    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });

  it('an older registration cleaning up late does not remove a newer one', () => {
    const older = heading('older');
    const newer = heading('newer');
    document.body.append(older, newer);
    const unregisterOlder = registerScrollTarget(SCROLL_TARGETS.BACKLINKS, older);
    cleanups.push(registerScrollTarget(SCROLL_TARGETS.BACKLINKS, newer));
    unregisterOlder();

    scrollToSection(SCROLL_TARGETS.BACKLINKS);

    expect(newer.scrollIntoView).toHaveBeenCalled();
    expect(older.scrollIntoView).not.toHaveBeenCalled();
  });

  it('a detached heading is not a target', () => {
    const target = heading('detached');
    cleanups.push(registerScrollTarget(SCROLL_TARGETS.COMMENTS, target));

    scrollToSection(SCROLL_TARGETS.COMMENTS);

    expect(target.scrollIntoView).not.toHaveBeenCalled();
  });

  it('scrollTargetRef registers on attach and cleans up on detach', () => {
    const ref = scrollTargetRef(SCROLL_TARGETS.COMMENTS);
    const target = heading('ref');
    document.body.appendChild(target);
    const cleanup = ref(target);
    scrollToSection(SCROLL_TARGETS.COMMENTS);
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1);

    cleanup?.();
    scrollToSection(SCROLL_TARGETS.COMMENTS);
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(ref(null)).toBeUndefined();
  });
});
