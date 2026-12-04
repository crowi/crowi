import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useAuth, useAppInfo, usePageAccessSummary } = vi.hoisted(() => ({ useAuth: vi.fn(), useAppInfo: vi.fn(), usePageAccessSummary: vi.fn() }));
vi.mock('./use-auth', () => ({ useAuth }));
vi.mock('./use-app-info', () => ({ useAppInfo }));
vi.mock('./use-page-access', () => ({ usePageAccessSummary }));

import { usePageLevelGate } from './use-page-level-gate';

const model = (effectiveLevel: string) => ({ data: { authorityMode: 'model', effectiveLevel, canManage: effectiveLevel === 'manage' } });

beforeEach(() => {
  useAuth.mockReturnValue({ isAuthenticated: true });
  useAppInfo.mockReturnValue({ data: { authorityMode: 'model' } });
  usePageAccessSummary.mockReturnValue({ data: undefined });
});

describe('usePageLevelGate', () => {
  it.each([
    ['read', 'edit', true],
    ['comment', 'edit', true],
    ['edit', 'edit', false],
    ['edit', 'manage', true],
    ['manage', 'manage', false],
    ['none', 'read', true],
  ] as const)('a viewer at %s asking for %s is denied: %s', (level, required, denied) => {
    usePageAccessSummary.mockReturnValue(model(level));
    const { result } = renderHook(() => usePageLevelGate('p1'));
    expect(result.current.denies(required)).toBe(denied);
    expect(result.current.known).toBe(true);
  });

  it('denies nothing while the summary is unknown (loading or failed)', () => {
    const { result } = renderHook(() => usePageLevelGate('p1'));
    expect(result.current.denies('manage')).toBe(false);
    expect(result.current.known).toBe(false);
  });

  it('denies nothing under legacy authority, and does not ask for the summary there', () => {
    useAppInfo.mockReturnValue({ data: { authorityMode: 'legacy' } });
    usePageAccessSummary.mockReturnValue({ data: { authorityMode: 'legacy', effectiveLevel: null, canManage: false } });
    const { result } = renderHook(() => usePageLevelGate('p1'));
    expect(result.current.denies('manage')).toBe(false);
    expect(usePageAccessSummary).toHaveBeenCalledWith('p1', { enabled: false });
  });

  it('denies nothing once a refetch failed, though the earlier data is still held', () => {
    usePageAccessSummary.mockReturnValue({ ...model('read'), isError: true });
    const { result } = renderHook(() => usePageLevelGate('p1'));
    expect(result.current.denies('edit')).toBe(false);
  });

  it('denies nothing from data held over from before the viewer signed out', () => {
    useAuth.mockReturnValue({ isAuthenticated: false });
    usePageAccessSummary.mockReturnValue(model('read'));
    const { result } = renderHook(() => usePageLevelGate('p1'));
    expect(result.current.denies('edit')).toBe(false);
  });

  it('does not ask for the summary for an anonymous viewer', () => {
    useAuth.mockReturnValue({ isAuthenticated: false });
    renderHook(() => usePageLevelGate('p1'));
    expect(usePageAccessSummary).toHaveBeenCalledWith('p1', { enabled: false });
  });
});
