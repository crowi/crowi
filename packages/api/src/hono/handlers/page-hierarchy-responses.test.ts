import { answerFailure, answerRefusal } from './page-hierarchy-responses';

describe('the top page `/` keeping a policy of its own answers 409 ROOT_PAGE_FOLLOWS_DEFAULT, as the page-access routes do', () => {
  const body = { error: { code: 'ROOT_PAGE_FOLLOWS_DEFAULT', message: 'The top page follows the wiki-wide default and cannot hold its own policy' } };

  it('answers a refusal before any operation exists', () => {
    expect(answerRefusal({ status: 409, code: 'ROOT_PAGE_FOLLOWS_DEFAULT' })).toEqual({ status: 409, body });
  });

  it('answers the same refusal stored by an operation that re-planned under the gate', () => {
    expect(answerFailure('root-page-follows-default', null)).toEqual({ status: 409, body });
  });
});
