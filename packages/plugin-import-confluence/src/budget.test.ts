import { RetainedBudget } from './budget';

test('counts persistent and open scopes against one limit, and gives a closed scope back', () => {
  const budget = new RetainedBudget(100);
  budget.chargePersistent(40);
  const first = budget.openScope();
  first.charge(30);
  const second = budget.openScope();
  second.charge(30);
  // Exactly the limit is kept; one more is refused before it is added.
  expect(() => second.charge(1)).toThrow(expect.objectContaining({ code: 'import.source.result_limit' }));
  expect(() => budget.chargePersistent(1)).toThrow(expect.objectContaining({ code: 'import.source.result_limit' }));
  first.close();
  first.close();
  budget.chargePersistent(30);
  expect(() => budget.chargePersistent(1)).toThrow(expect.objectContaining({ code: 'import.source.result_limit' }));
  second.close();
  second.charge(1000);
  budget.chargePersistent(30);
});
