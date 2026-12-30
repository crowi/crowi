import { selectImportSearchSample } from './import-finish-checks';

const page = (pageId: string, path: string, readers: string[]) => ({ pageId, path, readerIds: new Set(readers) });
const select = (pages: ReturnType<typeof page>[], active: string[], inactive: string[] = []) =>
  selectImportSearchSample({ pages, activeIds: new Set(active), inactiveIds: inactive });

describe('selectImportSearchSample', () => {
  it('prefers, by path then id, a page an active person cannot read, with the first reader and non-reader', () => {
    const pages = [page('1', '/a', ['r1', 'r2', 'n']), page('3', '/c', ['r2']), page('2', '/b', ['r2', 'r1'])];
    expect(select(pages, ['r2', 'r1', 'n'], ['i'])).toEqual({
      kind: 'sample',
      sample: { pageId: '2', path: '/b', readerId: 'r1', nonReader: { kind: 'active', id: 'n' } },
    });
    expect(select([page('9', '/a', ['r']), page('1', '/a', ['r'])], ['r', 'n'])).toMatchObject({ sample: { pageId: '1' } });
  });

  it('orders paths by their bytes', () => {
    expect(select([page('1', '/b', ['r']), page('2', '/B', ['r'])], ['r'])).toMatchObject({ sample: { path: '/B' } });
  });

  it('falls back to the first inactive person who cannot read the first page, then to nobody', () => {
    const pages = [page('2', '/b', ['r', 'i1']), page('1', '/a', ['r', 'i1'])];
    expect(select(pages, ['r'], ['i1', 'i2'])).toMatchObject({ sample: { pageId: '1', nonReader: { kind: 'inactive', id: 'i2' } } });
    expect(select(pages, ['r'], ['i1'])).toMatchObject({ sample: { pageId: '1', nonReader: { kind: 'absent' } } });
  });

  it('skips a page nobody active can read', () => {
    expect(select([page('1', '/a', ['i']), page('2', '/b', ['r'])], ['r'], ['i'])).toMatchObject({ sample: { pageId: '2' } });
  });

  it('says why there is no sample', () => {
    expect(select([], ['r'])).toEqual({ kind: 'no-pages' });
    expect(select([page('1', '/a', ['i'])], ['r'], ['i'])).toEqual({ kind: 'no-reader' });
    expect(select([page('1', '/a', [])], [])).toEqual({ kind: 'no-reader' });
  });
});
