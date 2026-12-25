import type { MovePreview, MoveStrategy } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HierarchyReviewPanel, type ReviewOperation } from './hierarchy-review-panel';

const base: MovePreview = {
  mode: 'model',
  sameScope: true,
  visiblePageCount: 1,
  visibleAnchorCount: 0,
  canExecute: true,
  allowedStrategies: [],
  previewToken: 'v1.token',
  effects: [
    { kind: 'source-remainder', visiblePageCount: 0 },
    { kind: 'destination-absorption', visiblePageCount: 0 },
    { kind: 'restore-self', visiblePageCount: 0 },
    { kind: 'flatten', visiblePageCount: 0 },
  ],
  confirmation: { scopeEffect: { digest: 'digest' } },
};

const crossScope = {
  sameScope: false,
  allowedStrategies: [
    { strategy: 'adopt-destination', allowed: true, reason: null },
    { strategy: 'keep-original', allowed: true, reason: null },
  ],
} satisfies Partial<MovePreview>;

function preview(overrides: Partial<MovePreview>, counts: Partial<Record<MovePreview['effects'][number]['kind'], number>> = {}): MovePreview {
  return { ...base, ...overrides, effects: base.effects.map((effect) => ({ ...effect, visiblePageCount: counts[effect.kind] ?? 0 })) };
}

const move = (fromPath: string, toPath: string, subtree = false): ReviewOperation => ({ kind: 'move', fromPath, toPath, subtree });

function renderPanel(review: MovePreview, operation: ReviewOperation, strategy: MoveStrategy | null = null) {
  render(
    <HierarchyReviewPanel
      preview={review}
      operation={operation}
      strategy={strategy}
      onStrategyChange={vi.fn()}
      destructiveAcknowledged={false}
      onDestructiveAcknowledgedChange={vi.fn()}
    />,
  );
  const panel = screen.getByTestId('hierarchy-review');
  return { text: panel.textContent ?? '', items: [...panel.querySelectorAll('li')].map((li) => li.textContent) };
}

describe('HierarchyReviewPanel', () => {
  it('portalizing a page with its own permissions says they carry over, with no line about pages left behind', () => {
    const { text, items } = renderPanel(preview({ visibleAnchorCount: 1 }), move('/hr/salary', '/hr/salary/'));
    expect(text).toContain(m['page.hierarchy.lead_carry_over']({ path: '/hr/salary/' }));
    expect(items).toEqual([]);
  });

  it('a move within one scope names the pages left behind and the place they follow afterwards', () => {
    const { text, items } = renderPanel(preview({ visibleAnchorCount: 1, visiblePageCount: 3 }, { 'source-remainder': 2 }), move('/hr/salary', '/hr/pay'));
    expect(text).toContain(m['page.hierarchy.lead_carry_over']({ path: '/hr/pay' }));
    expect(items).toEqual([m['page.hierarchy.effect_source_remainder']({ count: 2, path: '/hr/salary', parent: '/hr/' })]);
    expect(items[0]).toBe('元の場所 /hr/salary の下に残る 2 件のページは、/hr/ と同じ権限に従うようになります。');
  });

  it('a move within one scope names the pages already at the destination that come under this page', () => {
    const { items } = renderPanel(preview({ visibleAnchorCount: 1, visiblePageCount: 2 }, { 'destination-absorption': 1 }), move('/hr/salary', '/hr/pay/'));
    expect(items).toEqual([m['page.hierarchy.effect_destination_absorption']({ count: 1, path: '/hr/pay/' })]);
  });

  it('a move into another scope before a choice asks for one and claims no change yet', () => {
    const { text, items } = renderPanel(preview({ ...crossScope, canExecute: false, previewToken: null }), move('/hr/salary', '/eng/salary'));
    expect(text).toContain(m['page.hierarchy.lead_choose']({ path: '/eng/salary' }));
    expect(items).toEqual([]);
  });

  it('adopting the destination says the page follows the destination, drops its own permissions, and names the pages left behind', () => {
    const { text, items } = renderPanel(
      preview({ ...crossScope, visibleAnchorCount: 1, visiblePageCount: 3 }, { flatten: 1, 'source-remainder': 2 }),
      move('/hr/salary', '/eng/salary'),
      'adopt-destination',
    );
    expect(text).toContain(m['page.hierarchy.lead_adopt']({ parent: '/eng/' }));
    expect(items).toEqual([
      m['page.hierarchy.effect_flatten_self'](),
      m['page.hierarchy.effect_source_remainder']({ count: 2, path: '/hr/salary', parent: '/hr/' }),
    ]);
  });

  it('adopting the destination for a subtree counts the moved pages and the ones losing their own permissions', () => {
    const { text, items } = renderPanel(
      preview({ ...crossScope, visibleAnchorCount: 2, visiblePageCount: 4 }, { flatten: 2 }),
      move('/hr/salary', '/eng/salary', true),
      'adopt-destination',
    );
    expect(text).toContain(m['page.hierarchy.lead_adopt_many']({ count: 4, parent: '/eng/' }));
    expect(items).toEqual([m['page.hierarchy.effect_flatten']({ count: 2 })]);
  });

  it('keeping the permissions of a page with its own says they carry over and names the pages it takes in', () => {
    const { text, items } = renderPanel(
      preview({ ...crossScope, visibleAnchorCount: 1, visiblePageCount: 2 }, { 'destination-absorption': 1 }),
      move('/hr/salary', '/eng/salary/'),
      'keep-original',
    );
    expect(text).toContain(m['page.hierarchy.lead_carry_over']({ path: '/eng/salary/' }));
    expect(items).toEqual([m['page.hierarchy.effect_destination_absorption']({ count: 1, path: '/eng/salary/' })]);
  });

  it('keeping the permissions of a page that inherits says it takes them as its own', () => {
    const { text } = renderPanel(preview({ ...crossScope }), move('/hr/salary', '/eng/salary'), 'keep-original');
    expect(text).toContain(m['page.hierarchy.lead_keep_inherited']({ path: '/eng/salary' }));
  });

  it('keeping the permissions for a subtree counts the moved pages', () => {
    const { text, items } = renderPanel(
      preview({ ...crossScope, visibleAnchorCount: 2, visiblePageCount: 3 }, { flatten: 1 }),
      move('/hr/salary', '/eng/salary', true),
      'keep-original',
    );
    expect(text).toContain(m['page.hierarchy.lead_keep_many']({ count: 3 }));
    expect(items).toEqual([m['page.hierarchy.effect_flatten']({ count: 1 })]);
  });

  it('trashing a page with its own permissions names the pages under it and what they follow afterwards', () => {
    const { text, items } = renderPanel(preview({ visibleAnchorCount: 1, visiblePageCount: 2 }, { 'source-remainder': 2 }), {
      kind: 'trash',
      path: '/hr/salary',
    });
    expect(text).toContain(m['page.hierarchy.lead_trash']());
    expect(items).toEqual([m['page.hierarchy.effect_trash_remainder']({ count: 2, parent: '/hr/' })]);
  });

  it('restoring a page with its own permissions keeps them and names the pages it takes in at its original place', () => {
    const { text, items } = renderPanel(preview({ visibleAnchorCount: 1, visiblePageCount: 2 }, { 'restore-self': 1, 'destination-absorption': 1 }), {
      kind: 'restore',
      trashPath: '/trash/hr/salary',
    });
    expect(text).toContain(m['page.hierarchy.lead_restore_own']({ path: '/hr/salary' }));
    expect(items).toEqual([m['page.hierarchy.effect_destination_absorption']({ count: 1, path: '/hr/salary' })]);
  });

  it('restoring a page that inherits says it follows the place it returns to', () => {
    const { text, items } = renderPanel(preview({}, { 'restore-self': 1 }), { kind: 'restore', trashPath: '/trash/hr/salary' });
    expect(text).toContain(m['page.hierarchy.lead_restore_inherit']({ path: '/hr/salary', parent: '/hr/' }));
    expect(items).toEqual([]);
  });
});
