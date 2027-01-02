import { highlightingFor } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
// Loaded here so that a slow machine spends no test's time limit on it; `vi.resetModules` keeps the transformed files.
import '../src/components/editor/build-extensions';
import type { SessionCallbacks } from './session';

// jsdom has no layout, which CodeMirror measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

const sessions: FakeSession[] = [];

class FakeSession {
  save = vi.fn(async () => ({ ok: true, revisionId: 'r1' }));
  reconnect = vi.fn();
  stopEditing = vi.fn();
  constructor(
    readonly options: unknown,
    readonly callbacks: SessionCallbacks,
  ) {
    sessions.push(this);
  }
}

vi.mock('./session', () => ({ CollabSession: FakeSession }));

interface Api {
  start(options: unknown): void;
  command(name: string): void;
  save(): Promise<unknown>;
  reconnect(): void;
  setFontSize(size: number): void;
  stopEditing(): void;
}

const posted: { type: string }[] = [];
let dark = false;

async function load(): Promise<Api> {
  vi.resetModules();
  await import('./main');
  return (window as unknown as { crowiEditor: Api }).crowiEditor;
}

function start(api: Api, body = 'hello'): FakeSession {
  api.start({ url: 'ws://wiki/collab', pageId: 'p', fontSize: 17, user: { id: 'u' } });
  const session = sessions.at(-1) as FakeSession;
  const doc = new Y.Doc();
  const text = doc.getText('content');
  text.insert(0, body);
  const gate = { hold: vi.fn(), release: vi.fn() };
  session.callbacks.onReady({
    doc,
    text,
    awareness: new Awareness(doc),
    undoManager: new Y.UndoManager(text),
    gate: gate as never,
  });
  return session;
}

const view = () => EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement) as EditorView;

beforeEach(() => {
  sessions.length = 0;
  posted.length = 0;
  dark = false;
  vi.stubGlobal('webkit', {
    messageHandlers: {
      crowi: {
        postMessage: async (message: { type: string }) => {
          posted.push(message);
        },
      },
    },
  });
  vi.stubGlobal('matchMedia', () => ({ matches: dark, addEventListener: () => {} }));
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('window.crowiEditor', () => {
  it('announces itself, then binds the editor to the first synced document', async () => {
    const api = await load();
    expect(posted).toEqual([{ type: 'loaded' }]);

    start(api);

    expect(view().state.doc.toString()).toBe('hello');
    expect(posted.at(-1)).toEqual({ type: 'ready', length: 5 });
  });

  it('runs commands, but only done while readonly', async () => {
    const api = await load();
    const session = start(api, 'x');

    api.command('bold');
    expect(view().state.doc.toString()).toBe('****x');

    session.callbacks.onReadonly({ readonly: true, replacing: false });
    const blur = vi.spyOn(view().contentDOM, 'blur');
    api.command('bold');
    api.command('toString');
    api.command('done');

    expect(view().state.doc.toString()).toBe('****x');
    expect(view().state.readOnly).toBe(true);
    expect(blur).toHaveBeenCalledOnce();

    session.callbacks.onReadonly({ readonly: false, replacing: true });
    expect(view().state.readOnly).toBe(true);
  });

  it('passes save, reconnect, stopEditing and the font size through', async () => {
    const api = await load();
    api.reconnect();
    await expect(api.save()).resolves.toEqual({ ok: false, code: 'NOT_READY' });

    const session = start(api);
    await expect(api.save()).resolves.toEqual({ ok: true, revisionId: 'r1' });
    api.reconnect();
    api.stopEditing();
    api.setFontSize(30);
    api.setFontSize(Number.NaN);

    expect(session.reconnect).toHaveBeenCalledOnce();
    expect(session.stopEditing).toHaveBeenCalledOnce();
    expect(getComputedStyle(view().dom).fontSize).toBe('30px');
  });

  it('layers the dark highlight as the web editor does', async () => {
    dark = true;
    const api = await load();
    start(api, '# title');
    const { buildExtensions } = await import('../src/components/editor/build-extensions');
    const { editorThemeExtension } = await import('../src/components/editor/dark-theme');
    const web = EditorState.create({
      extensions: [...buildExtensions({ autocomplete: false, linkCardEnabled: false }), editorThemeExtension('dark')],
    });

    for (const tag of [tags.heading, tags.link, tags.processingInstruction]) {
      expect(highlightingFor(view().state, [tag])).toBe(highlightingFor(web, [tag]));
    }
    expect(highlightingFor(web, [tags.heading])).toContain(' ');
  });
});
