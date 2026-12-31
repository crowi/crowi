/**
 * These modules import one another in a ring. Whichever of them a process loads first, none may read a value of
 * another while it is still being evaluated.
 */
describe('a module of the pointer operation ring, loaded first', () => {
  it.each([
    'pointer-operation',
    'user-home-access',
    'anchor-ops',
    'link-claim-retirement-confirmation',
    'recovery-repair-page',
    'batch-move-operations',
  ])('%s loads', (name) => {
    jest.isolateModules(() => {
      expect(() => jest.requireActual(`./${name}`)).not.toThrow();
    });
  });
});
