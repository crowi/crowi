import { ARTIFACT_BLOCKED_MESSAGE_TYPE, ARTIFACT_ESCAPE_MESSAGE_TYPE, ARTIFACT_HEIGHT_MESSAGE_TYPE, ARTIFACT_NAVIGATE_MESSAGE_TYPE } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAppInfo } from '@/lib/use-app-info.test-helpers';

const { useAppInfo, mutateAsync, reset, routerPush } = vi.hoisted(() => ({
  useAppInfo: vi.fn(),
  mutateAsync: vi.fn(),
  reset: vi.fn(),
  routerPush: vi.fn(),
}));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
vi.mock('@/lib/use-artifact-url', () => ({ useMintEmbeddedArtifactUrl: () => ({ mutateAsync, reset }) }));
vi.mock('next/navigation', () => {
  const router = { push: routerPush };
  return { useRouter: () => router };
});

import { MAX_ARTIFACT_FRAME_HEIGHT } from './artifact-frame-bridge';
import { EMBEDDED_ARTIFACT_AUTO_MOUNT_LIMIT, EmbeddedArtifactBlock, EmbeddedArtifactProvider } from './embedded-artifact-frame';
import { PageContentOverlayProvider, useClosePageContentOverlays } from './page-content-boundary';

const ORIGIN = 'https://artifacts.example';
const PAGE_ID = 'a'.repeat(24);
const attachmentId = (n: number) => n.toString(16).padStart(24, '0');
const urlFor = (id: string) => `${ORIGIN}/api/artifact/embedded/${id}?t=tok`;

/** Stands in for the browser's observer: nothing is near the viewport until a test says so. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  targets: Element[] = [];
  constructor(
    private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void,
    readonly options?: { rootMargin?: string },
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  disconnect() {
    this.targets = [];
  }
  enter() {
    this.callback([{ isIntersecting: true }]);
  }
}

const blocks = () => screen.getAllByTestId('embedded-artifact');
const frames = () => Array.from(document.querySelectorAll('iframe'));
const button = (name: string) => screen.getByRole('button', { name });
const queryButtons = (name: string) => screen.queryAllByRole('button', { name });

/** Flushes mint promises resolved outside of `fireEvent`. */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Brings the given blocks (all of them by default) near the viewport. */
async function scrollTo(...targets: Element[]) {
  const wanted = targets.length > 0 ? targets : blocks();
  act(() => {
    for (const observer of [...FakeIntersectionObserver.instances]) {
      if (observer.targets.some((target) => wanted.includes(target))) observer.enter();
    }
  });
  await flush();
}

function embeds(ids: number[], pagePath = '/docs/host') {
  return (
    <EmbeddedArtifactProvider pageId={PAGE_ID} pagePath={pagePath}>
      {ids.map((n) => (
        <EmbeddedArtifactBlock key={attachmentId(n)} attachmentId={attachmentId(n)} title={`Chart ${n}`} />
      ))}
    </EmbeddedArtifactProvider>
  );
}

const range = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

function setDelivery(artifactDelivery: { enabled: boolean; origin: string | null }) {
  useAppInfo.mockReturnValue({ data: makeAppInfo({ artifactDelivery }), isError: false });
}

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  setDelivery({ enabled: true, origin: ORIGIN });
  mutateAsync.mockImplementation(async ({ attachmentId: id }: { attachmentId: string }) => ({ url: urlFor(id), expiresAt: '2026-05-01T00:01:00.000Z' }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('EmbeddedArtifactBlock — start', () => {
  it('AC-28: neither mints nor mounts a frame until it comes near the viewport', async () => {
    render(embeds([1]));
    await flush();
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(0);
    expect(FakeIntersectionObserver.instances[0].options?.rootMargin).toBe('300px');

    await scrollTo();
    expect(mutateAsync).toHaveBeenCalledExactlyOnceWith({ pageId: PAGE_ID, attachmentId: attachmentId(1) });
    expect(frames()).toHaveLength(1);
  });

  it('AC-28: starts at once where IntersectionObserver does not exist', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    render(embeds([1]));
    await flush();
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(frames()).toHaveLength(1);
  });

  it('AC-30: points an unsandboxed outer frame at the relay, and always shows the title and sandbox notice', async () => {
    render(embeds([1]));
    expect(blocks()[0].textContent).toContain('Chart 1');
    expect(screen.getByTitle('Chart 1').textContent).toBe('Chart 1');
    expect(blocks()[0].textContent).toContain(m['page.artifact.sandbox_notice_generated']());

    await scrollTo();
    const [frame] = frames();
    expect(frame.getAttribute('src')).toBe(`/_artifact-frame?src=${encodeURIComponent(urlFor(attachmentId(1)))}`);
    expect(frame.hasAttribute('sandbox')).toBe(false);
    expect(frame.hasAttribute('referrerpolicy')).toBe(false);
    expect(frame.getAttribute('title')).toBe('Chart 1');
    expect(blocks()[0].textContent).toContain('Chart 1');
    expect(blocks()[0].textContent).toContain(m['page.artifact.sandbox_notice_generated']());
    expect(blocks()[0].textContent).toContain(m['page.artifact.sandbox_notice_input_note']());
  });
});

describe('EmbeddedArtifactBlock — automatic start limit', () => {
  const OVER = EMBEDDED_ARTIFACT_AUTO_MOUNT_LIMIT + 1;

  it('AC-29: holds the ninth frame until the reader asks for it', async () => {
    render(embeds(range(OVER)));
    await scrollTo();
    expect(mutateAsync).toHaveBeenCalledTimes(8);
    expect(frames()).toHaveLength(8);
    expect(blocks()[8].textContent).toContain(m['page.artifact.embedded_held_body']());

    fireEvent.click(button(m['page.artifact.embedded_show']()));
    await flush();
    expect(mutateAsync).toHaveBeenCalledTimes(9);
    expect(frames()).toHaveLength(9);
  });

  it('AC-29: reloading one frame does not use up the limit', async () => {
    render(embeds(range(8)));
    await scrollTo(blocks()[0]);
    for (let i = 0; i < 10; i += 1) {
      fireEvent.click(button(m['page.artifact.reload']()));
      await flush();
    }
    await scrollTo(...blocks().slice(1));
    expect(frames()).toHaveLength(8);
    expect(queryButtons(m['page.artifact.embedded_show']())).toHaveLength(0);
  });

  it('AC-29: an unmounted or failed frame frees its place for one that comes near later, not for one already held', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('nope'));
    const all = range(11);
    const { rerender } = render(embeds(all));
    // The first fails, so the next eight all start.
    await scrollTo(blocks()[0]);
    await scrollTo(...blocks().slice(1, 9));
    expect(frames()).toHaveLength(8);

    await scrollTo(blocks()[9]);
    expect(queryButtons(m['page.artifact.embedded_show']())).toHaveLength(1);

    rerender(embeds(all.filter((n) => n !== 2)));
    await scrollTo(blocks()[9]);
    expect(frames()).toHaveLength(8);
    expect(mutateAsync).toHaveBeenLastCalledWith({ pageId: PAGE_ID, attachmentId: attachmentId(11) });
    expect(queryButtons(m['page.artifact.embedded_show']())).toHaveLength(1);
  });

  it('AC-29: starts all eight under StrictMode', async () => {
    render(<StrictMode>{embeds(range(OVER))}</StrictMode>);
    await scrollTo();
    expect(frames()).toHaveLength(8);
    expect(queryButtons(m['page.artifact.embedded_show']())).toHaveLength(1);
  });
});

/** Stands in for what `/_artifact-frame` loads: one nested frame, whose window is the only accepted sender. */
function nestedWindow(frame: HTMLIFrameElement): Window {
  const outer = frame.contentDocument;
  if (!outer) throw new Error('the outer frame has no document');
  const root = outer.appendChild(outer.createElement('html'));
  const inner = root.appendChild(outer.createElement('iframe'));
  if (!inner.contentWindow) throw new Error('the nested frame has no window');
  return inner.contentWindow;
}

function post(source: Window, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source }));
  });
}

describe('EmbeddedArtifactBlock — frame messages', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'userActivation');
    Reflect.deleteProperty(document, 'activeElement');
  });

  it('AC-31: sizes each frame from its own reports only, up to the cap', async () => {
    render(embeds([1, 2]));
    await scrollTo();
    const [first, second] = frames();
    const firstWindow = nestedWindow(first);
    const secondWindow = nestedWindow(second);

    post(firstWindow, { type: ARTIFACT_HEIGHT_MESSAGE_TYPE, height: 500 });
    expect(first.style.height).toBe('500px');
    expect(second.style.height).toBe('');

    post(secondWindow, { type: ARTIFACT_HEIGHT_MESSAGE_TYPE, height: MAX_ARTIFACT_FRAME_HEIGHT * 2 });
    expect(first.style.height).toBe('500px');
    expect(second.style.height).toBe(`${MAX_ARTIFACT_FRAME_HEIGHT}px`);
  });

  it('AC-31: resolves a link against the host page and moves only after confirmation', async () => {
    render(embeds([1, 2], '/docs/host'));
    await scrollTo();
    const [first] = frames();
    const firstWindow = nestedWindow(first);
    Object.defineProperty(navigator, 'userActivation', { value: { isActive: true }, configurable: true });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'activeElement', { get: () => first, configurable: true });

    // The parent input clock is not installed, so no activation is taken on trust.
    post(firstWindow, { type: ARTIFACT_NAVIGATE_MESSAGE_TYPE, href: 'guide', disposition: 'same-tab' });
    expect(screen.getAllByTestId('artifact-navigate-confirm')).toHaveLength(1);
    expect(routerPush).not.toHaveBeenCalled();

    fireEvent.click(button(m['page.artifact.navigate_confirm_open']()));
    expect(routerPush).toHaveBeenCalledExactlyOnceWith('/docs/guide');

    // A link held by the document that a reload replaced goes with it.
    post(firstWindow, { type: ARTIFACT_NAVIGATE_MESSAGE_TYPE, href: 'guide', disposition: 'same-tab' });
    expect(screen.getAllByTestId('artifact-navigate-confirm')).toHaveLength(1);
    fireEvent.click(screen.getAllByRole('button', { name: m['page.artifact.reload']() })[0]);
    await flush();
    expect(screen.queryByTestId('artifact-navigate-confirm')).toBeNull();
  });
});

describe('EmbeddedArtifactBlock — blocked content', () => {
  it('says so on the frame that reported it, until that frame is reloaded', async () => {
    render(embeds([1, 2]));
    await scrollTo();
    const notices = () => screen.queryAllByText(m['page.artifact.blocked_notice']());
    expect(notices()).toHaveLength(0);

    post(nestedWindow(frames()[1]), { type: ARTIFACT_BLOCKED_MESSAGE_TYPE });
    expect(notices()).toHaveLength(1);
    expect(blocks()[1].contains(notices()[0])).toBe(true);

    fireEvent.click(screen.getAllByRole('button', { name: m['page.artifact.reload']() })[1]);
    await flush();
    expect(notices()).toHaveLength(0);
  });
});

describe('EmbeddedArtifactBlock — reload', () => {
  it('AC-32: mints again and mounts a new frame, and shows the placeholder when that mint fails', async () => {
    render(embeds([1]));
    await scrollTo();
    const [before] = frames();

    fireEvent.click(button(m['page.artifact.reload']()));
    await flush();
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).not.toBe(before);

    mutateAsync.mockRejectedValueOnce(new Error('nope'));
    fireEvent.click(button(m['page.artifact.reload']()));
    await flush();
    expect(frames()).toHaveLength(0);
    expect(screen.getByText(m['page.artifact.embedded_unavailable_title']())).toBeInTheDocument();
  });

  it('keeps the frame around the artifact, and its height, while a reload is on its way', async () => {
    render(embeds([1]));
    await scrollTo();
    const [before] = frames();
    post(nestedWindow(before), { type: ARTIFACT_HEIGHT_MESSAGE_TYPE, height: 700 });
    const around = before.parentElement;

    let resolve!: (value: { url: string; expiresAt: string }) => void;
    mutateAsync.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    fireEvent.click(button(m['page.artifact.reload']()));
    await flush();
    expect(frames()).toEqual([before]);
    expect(button(m['page.artifact.reload']())).toBeDisabled();

    resolve({ url: `${ORIGIN}/reloaded`, expiresAt: '' });
    await flush();
    const [after] = frames();
    expect(after).not.toBe(before);
    expect(after.getAttribute('src')).toContain(encodeURIComponent(`${ORIGIN}/reloaded`));
    expect(after.parentElement).toBe(around);
    expect(after.style.height).toBe('700px');
    expect(button(m['page.artifact.reload']())).toBeEnabled();
    post(nestedWindow(after), { type: ARTIFACT_HEIGHT_MESSAGE_TYPE, height: 300 });
    expect(after.style.height).toBe('300px');
  });

  it('AC-32: drops the response of a mint that a newer one replaced', async () => {
    render(embeds([1]));
    await scrollTo();
    const resolvers: Array<(url: string) => void> = [];
    mutateAsync.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push((url) => resolve({ url, expiresAt: '2026-05-01T00:01:00.000Z' }));
        }),
    );
    const reload = button(m['page.artifact.reload']());
    // Both clicks land before React re-renders.
    act(() => {
      reload.click();
      reload.click();
    });
    expect(resolvers).toHaveLength(2);

    resolvers[1](`${ORIGIN}/newer`);
    await flush();
    resolvers[0](`${ORIGIN}/older`);
    await flush();
    expect(frames()[0].getAttribute('src')).toContain(encodeURIComponent(`${ORIGIN}/newer`));
  });
});

describe('EmbeddedArtifactBlock — maximize', () => {
  const showPopover = vi.fn();
  const maximizeButtons = () => screen.getAllByRole('button', { name: m['page.artifact.maximize']() });
  const place = () => screen.getByTestId('artifact-running').parentElement as HTMLElement;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'showPopover', {
      configurable: true,
      value(this: HTMLElement) {
        showPopover(this, this.getAttribute('popover'));
        // jsdom hides an element with the attribute and has no open state to show it again.
        this.style.display = 'flex';
      },
    });
    // Available on purpose: the overlay must not reach for it.
    Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
    Reflect.deleteProperty(document, 'fullscreenEnabled');
  });

  it('AC-33: raises the same iframe to the top layer in place, without the Fullscreen API, and restores it', async () => {
    render(embeds([1]));
    await scrollTo();
    const [frame] = frames();
    const src = frame.getAttribute('src');
    const around = frame.parentElement;
    post(nestedWindow(frame), { type: ARTIFACT_HEIGHT_MESSAGE_TYPE, height: 500 });

    fireEvent.click(maximizeButtons()[0]);
    const dialog = screen.getByRole('dialog', { name: 'Chart 1' });
    expect(showPopover).toHaveBeenCalledExactlyOnceWith(dialog, 'manual');
    expect(blocks()[0].contains(dialog)).toBe(true);
    expect(document.documentElement.style.overflow).toBe('hidden');
    expect(frame.style.height).toBe('');
    expect(queryButtons(m['page.artifact.enter_fullscreen']())).toHaveLength(0);

    fireEvent.click(button(m['page.artifact.restore']()));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('artifact-running').hasAttribute('popover')).toBe(false);
    expect(document.documentElement.style.overflow).toBe('');
    expect(frame.style.height).toBe('500px');
    expect(frames()).toEqual([frame]);
    expect(frame.parentElement).toBe(around);
    expect(frame.getAttribute('src')).toBe(src);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps its height in the body while maximized, and until the artifact has measured itself again', async () => {
    render(embeds([1]));
    await scrollTo();
    vi.useFakeTimers();
    vi.spyOn(place(), 'getBoundingClientRect').mockReturnValue({ height: 640 } as DOMRect);

    fireEvent.click(maximizeButtons()[0]);
    expect(place().style.height).toBe('640px');
    fireEvent.click(button(m['page.artifact.restore']()));
    expect(place().style.height).toBe('');
    expect(place().style.minHeight).toBe('640px');
    act(() => vi.runAllTimers());
    expect(place().style.minHeight).toBe('');
  });

  it('maximizes only the pressed one, and restores it on Escape from the page or from its own artifact', async () => {
    render(embeds([1, 2]));
    await scrollTo();
    const [first, second] = frames();

    fireEvent.click(maximizeButtons()[1]);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog').contains(second)).toBe(true);

    post(nestedWindow(first), { type: ARTIFACT_ESCAPE_MESSAGE_TYPE });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    post(nestedWindow(second), { type: ARTIFACT_ESCAPE_MESSAGE_TYPE });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(maximizeButtons()[1]);

    fireEvent.click(maximizeButtons()[0]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes when the application opens a dialog of its own, which the top layer would cover', async () => {
    let closeOverlays!: () => void;
    function Application() {
      closeOverlays = useClosePageContentOverlays();
      return null;
    }
    render(
      <PageContentOverlayProvider>
        <Application />
        {embeds([1])}
      </PageContentOverlayProvider>,
    );
    await scrollTo();
    fireEvent.click(maximizeButtons()[0]);
    act(() => closeOverlays());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays maximized across a reload', async () => {
    render(embeds([1]));
    await scrollTo();
    fireEvent.click(maximizeButtons()[0]);
    fireEvent.click(button(m['page.artifact.reload']()));
    await flush();
    expect(screen.getByRole('dialog').contains(frames()[0])).toBe(true);
    expect(showPopover).toHaveBeenCalledTimes(1);
  });

  it('offers no maximize control where the browser has no top layer for it', async () => {
    Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
    render(embeds([1]));
    await scrollTo();
    expect(queryButtons(m['page.artifact.maximize']())).toHaveLength(0);
    expect(button(m['page.artifact.reload']())).toBeInTheDocument();
  });
});

describe('EmbeddedArtifactBlock — unavailable', () => {
  async function placeholderHtml(arrange: () => void): Promise<string> {
    arrange();
    render(embeds([1]));
    await scrollTo();
    const html = blocks()[0].innerHTML;
    expect(frames()).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Chart 1' }).getAttribute('href')).toBe(`/api/attachments/${attachmentId(1)}`);
    cleanup();
    return html;
  }

  it('AC-34: shows one identical placeholder with the attachment link whatever went wrong', async () => {
    const notFound = await placeholderHtml(() => mutateAsync.mockRejectedValue(new Error('Page not found')));
    const unprocessable = await placeholderHtml(() => mutateAsync.mockRejectedValue(new Error('delivery not configured')));
    const wrongOrigin = await placeholderHtml(() => mutateAsync.mockResolvedValue({ url: 'https://elsewhere.example/x', expiresAt: '' }));
    expect(reset).toHaveBeenCalled();
    mutateAsync.mockClear();
    const disabled = await placeholderHtml(() => setDelivery({ enabled: false, origin: null }));
    const unknown = await placeholderHtml(() => useAppInfo.mockReturnValue({ data: undefined, isError: true }));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(new Set([notFound, unprocessable, wrongOrigin, disabled, unknown]).size).toBe(1);
    expect(notFound).toContain(m['page.artifact.embedded_unavailable_title']());
  });
});
