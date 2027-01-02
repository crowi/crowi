import * as m from '@paraglide/messages.js';
import { setLocale } from '@paraglide/runtime.js';
import { afterAll, describe, expect, it } from 'vitest';
import en from '../../messages/en.json';
import ja from '../../messages/ja.json';
import { type PlanKind, planTitle } from './access-change-plan-title';
import {
  acknowledgementSentence,
  claimsRetire,
  groupPagesByFolder,
  mergeBindingRows,
  type PlanView,
  pagesSection,
  planConclusion,
  planSubject,
  refusalText,
  reviewFingerprint,
} from './access-change-plan-view';

const ID = 'a'.repeat(24);
const ROLE = 'c'.repeat(24);
const USER = 'd'.repeat(24);
const EVERYONE = 'e'.repeat(24);

const counts = (over: Partial<PlanView['impact']['counts']> = {}): PlanView['impact']['counts'] => ({
  usersLosingRead: 0,
  usersGainingRead: 0,
  usersLosingManage: 0,
  policyUserPairsLosingRead: 0,
  policyUserPairsGainingRead: 0,
  pageUserPairsLosingRead: 0,
  pageUserPairsGainingRead: 0,
  governedPageCount: 0,
  descendantPageCount: 0,
  trashPageCount: 0,
  draftPageCount: 0,
  retainedChildAnchorCount: 0,
  affectedPolicyCount: 0,
  ...over,
});

type PageDiff = Extract<PlanView['diff'], { kind: 'page-policy' }>;
const pageDiff = (linkChange: PageDiff['linkShare']['change'] = 'unchanged'): PageDiff => ({
  kind: 'page-policy',
  pageId: ID,
  path: '/founders/',
  policyState: { before: 'inherited', after: 'explicit' },
  bindings: { before: [], after: [] },
  inheritedSource: { before: null, after: null },
  linkShare: {
    before: linkChange === 'lowered' ? 'edit' : linkChange === 'disabled' ? 'read' : null,
    after: linkChange === 'disabled' ? null : 'read',
    change: linkChange,
    explanation: 'Anyone with the link',
  },
});

interface ViewOptions {
  diff?: PlanView['diff'];
  impact?: Partial<PlanView['impact']>;
  counts?: Partial<PlanView['impact']['counts']>;
  risk?: Partial<PlanView['risk']>;
  hasChanges?: boolean;
  approvable?: boolean;
  userNames?: PlanView['userNames'];
}

const view = (options: ViewOptions = {}): PlanView => ({
  hasChanges: options.hasChanges ?? true,
  approvable: options.approvable ?? true,
  diff: options.diff ?? pageDiff(),
  impact: {
    complete: true,
    truncated: false,
    unstable: false,
    evaluatedAt: '2026-01-01T00:00:00.000Z',
    limits: { activeUsers: 500, policies: 256, pages: 5000, userPolicyPairs: 128000, userPagePairs: 500000 },
    countsVisibility: 'admin',
    blockers: [],
    pages: [],
    hiddenCount: 0,
    displayTruncated: false,
    alreadyManagerlessPolicyIds: [],
    ...options.impact,
    counts: counts(options.counts),
  },
  risk: {
    expands: false,
    contracts: false,
    changesInheritance: false,
    proposerLosesManage: null,
    approverLosesManage: null,
    noActionableManager: null,
    ...options.risk,
  },
  everyoneRoleId: EVERYONE,
  roleNames: { [ROLE]: 'Editors', [EVERYONE]: 'everyone' },
  userNames: options.userNames ?? { [USER]: { name: 'Alice', username: 'alice' } },
});

const conclude = (options: ViewOptions = {}, input: { kind?: PlanKind; state?: 'proposed' | 'completed'; actorIsProposer?: boolean } = {}) =>
  planConclusion({
    plan: { state: input.state ?? 'proposed', staleReason: null, execution: null },
    kind: input.kind ?? 'page-policy.replace',
    view: view(options),
    actorIsProposer: input.actorIsProposer ?? true,
  });

const roleDiff = (name: string): PlanView['diff'] => {
  const attributes = { displayName: name, description: null, color: null, order: 0, status: 'active' as const };
  return { kind: 'role', roleId: ROLE, attributes: { before: attributes, after: { ...attributes, displayName: name } } };
};
const createDiff = (name: string): PlanView['diff'] => ({
  kind: 'role',
  roleId: ROLE,
  attributes: { before: null, after: { displayName: name, description: null, color: null, order: 0, status: 'active' } },
});
const membershipDiff: PlanView['diff'] = { kind: 'membership', userId: USER, roleId: ROLE, roleIds: { before: [], after: [ROLE] } };

const originalLocale = 'ja';
afterAll(() => setLocale(originalLocale, { reload: false }));

describe.each(['ja', 'en'] as const)('planTitle (%s)', (locale) => {
  const cases: Array<[PlanKind, PlanView['diff'], string, string]> = [
    ['page-policy.replace', pageDiff(), 'title_page_replace', 'done_page_replace'],
    ['page-policy.inherit', pageDiff(), 'title_page_inherit', 'done_page_inherit'],
    ['role.create', createDiff('経理'), 'title_role_create', 'done_role_create'],
    ['role.update', roleDiff('経理'), 'title_role_update', 'done_role_update'],
    ['role.delete', roleDiff('経理'), 'title_role_delete', 'done_role_delete'],
    ['membership.add', membershipDiff, 'title_membership_add', 'done_membership_add'],
    ['membership.remove', membershipDiff, 'title_membership_remove', 'done_membership_remove'],
  ];

  it.each(cases)('writes the title and completion of %s with names, never an id', (kind, diff, title, done) => {
    setLocale(locale, { reload: false });
    const subject = planSubject(kind, view({ diff }));
    const args = { path: '/founders/', role: diff.kind === 'role' ? '経理' : 'Editors', user: 'Alice' };
    const message = (key: string) => (m as unknown as Record<string, (a: typeof args) => string>)[`access_plan.${key}`](args);
    expect(planTitle(subject, 'title')).toBe(message(title));
    expect(planTitle(subject, 'done')).toBe(message(done));
    expect(planTitle(subject, 'title')).not.toContain(ROLE);
  });

  it('falls back when a name or path cannot be shown', () => {
    setLocale(locale, { reload: false });
    expect(planTitle({ kind: 'membership.add', path: null, roleName: null, userName: null })).toBe(
      m['access_plan.title_membership_add']({ user: m['access_plan.unknown_user'](), role: m['access_plan.unknown_role']() }),
    );
    expect(planTitle({ kind: 'page-policy.replace', path: null, roleName: null, userName: null })).toContain(m['access_plan.unreadable_page']());
    expect(planTitle(null)).toBe(m['access_plan.title_generic']());
  });
});

describe('planConclusion (table C)', () => {
  it('walks the rows in order', () => {
    setLocale('ja', { reload: false });
    expect(conclude({ hasChanges: false }, { state: 'completed' })).toMatchObject({ rule: 'C-1', tone: 'success' });
    expect(conclude({ hasChanges: false })).toMatchObject({ rule: 'C-2', tone: 'neutral', headline: m['access_plan.concl_no_changes']() });
    expect(conclude({ impact: { complete: false }, approvable: false })).toMatchObject({ rule: 'C-3', tone: 'warning' });
    const blocked = conclude({ approvable: false, impact: { blockers: [{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: ID }] } });
    expect(blocked.rule).toBe('C-4');
    expect(blocked.lines).toContain(m['access_plan.blocker_transition']());
    const owned = [
      { code: 'ROLE_OWNED' as const, provider: 'discord' },
      { code: 'ROLE_OWNERSHIP_CONFLICT' as const, providers: ['discord', 'other'] },
    ];
    expect(conclude({ approvable: false, impact: { blockers: owned } }).lines).toEqual([
      m['access_plan.blocker_role_owned']({ provider: 'discord' }),
      m['access_plan.blocker_role_ownership_conflict']({ providers: 'discord, other' }),
    ]);
    expect(conclude({ diff: createDiff('x') }, { kind: 'role.create' })).toMatchObject({ rule: 'C-5', tone: 'success' });
    expect(conclude({ counts: { usersLosingRead: 2, usersGainingRead: 1 } })).toMatchObject({ rule: 'C-6', tone: 'warning' });
    expect(conclude({ counts: { usersLosingRead: 1 }, risk: { expands: true } })).toMatchObject({ rule: 'C-7', tone: 'danger' });
    expect(conclude({ counts: { usersLosingRead: 1 }, risk: { expands: true } }).lines).toContain(m['access_plan.also_expands']());
    expect(conclude({ counts: { usersGainingRead: 1 } })).toMatchObject({ rule: 'C-8', tone: 'success' });
    expect(conclude({ counts: { usersGainingRead: 1 }, risk: { contracts: true } })).toMatchObject({ rule: 'C-8', tone: 'warning' });
    expect(conclude({ risk: { expands: true } })).toMatchObject({ rule: 'C-9', tone: 'success' });
    expect(conclude({ risk: { expands: true, contracts: true } })).toMatchObject({
      rule: 'C-9',
      tone: 'danger',
      headline: m['access_plan.concl_same_readers_both'](),
    });
    const hidden = { impact: { countsVisibility: 'admin-only' as const } };
    expect(conclude({ ...hidden, risk: { contracts: true } })).toMatchObject({ rule: 'C-10', tone: 'danger' });
    expect(conclude(hidden)).toMatchObject({ rule: 'C-10', tone: 'neutral', headline: m['access_plan.concl_direction_none']() });
    expect(conclude()).toMatchObject({ rule: 'C-11', tone: 'success' });
  });

  it('adds the link share line, the approver and proposer lines and the hidden counts note', () => {
    setLocale('ja', { reload: false });
    const level = m['access_plan.link_level_read']();
    const counted = (change: PageDiff['linkShare']['change']) => conclude({ diff: pageDiff(change), counts: { usersGainingRead: 1 } }).lines;
    expect(counted('enabled')).toContain(m['access_plan.link_enabled']({ level }));
    // Leaving the permissions above forgets who came in by the link, so a lower link leaves them nothing.
    expect(counted('lowered')).toContain(m['access_plan.link_may_close']());
    expect(counted('disabled')).toContain(m['access_plan.link_disabled']());
    expect(counted('enabled').join(' ')).not.toContain('Anyone with the link');
    expect(conclude({ risk: { approverLosesManage: false } }).lines).toContain(m['access_plan.approver_keeps']());
    expect(conclude({ risk: { approverLosesManage: true, proposerLosesManage: true } }, { actorIsProposer: false }).lines).toEqual(
      expect.arrayContaining([m['access_plan.approver_loses'](), m['access_plan.proposer_loses']()]),
    );
    expect(conclude({ impact: { countsVisibility: 'admin-only' } }).lines).toContain(m['access_plan.counts_admin_only']());
    expect(conclude({ diff: createDiff('x'), impact: { countsVisibility: 'admin-only' } }, { kind: 'role.create' }).lines).not.toContain(
      m['access_plan.counts_admin_only'](),
    );
  });

  it('counts pages only when every person loses every governed page, or there is one person', () => {
    setLocale('ja', { reload: false });
    const headline = (usersLosingRead: number, pageUserPairsLosingRead: number, governedPageCount: number) =>
      conclude({ counts: { usersLosingRead, pageUserPairsLosingRead, governedPageCount } }).headline;
    const people = (n: number) => (n === 1 ? m['access_plan.people_one']() : m['access_plan.people']({ n }));
    const pages = (n: number) => m['access_plan.pages_count']({ n });
    expect(headline(2, 28, 14)).toBe(m['access_plan.concl_losing_pages']({ people: people(2), pages: pages(14) }));
    expect(headline(1, 3, 14)).toBe(m['access_plan.concl_losing_pages']({ people: people(1), pages: pages(3) }));
    expect(headline(2, 20, 14)).toBe(m['access_plan.concl_losing']({ people: people(2) }));
    expect(headline(1, 0, 14)).toBe(m['access_plan.concl_losing']({ people: people(1) }));
    expect(conclude({ counts: { usersGainingRead: 1, pageUserPairsGainingRead: 12, governedPageCount: 12 } }).headline).toBe(
      m['access_plan.concl_gaining_pages']({ people: people(1), pages: pages(12) }),
    );
    // The page pairs include whoever came in by the link, so a change to the link names no number of pages.
    expect(conclude({ diff: pageDiff('disabled'), counts: { usersLosingRead: 1, pageUserPairsLosingRead: 2, governedPageCount: 1 } }).headline).toBe(
      m['access_plan.concl_losing']({ people: people(1) }),
    );
  });
});

describe.each(['ja', 'en'] as const)('link sharing in the conclusion and the confirmation (%s, AC-39)', (locale) => {
  const word = (level: 'read' | 'comment' | 'edit') =>
    (locale === 'ja' ? { read: '閲覧', comment: 'コメント', edit: '編集' } : { read: 'view', comment: 'comment on', edit: 'edit' })[level];
  const link = (change: PageDiff['linkShare']['change'], before: 'read' | 'comment' | 'edit' | null, after: 'read' | 'comment' | 'edit' | null): PageDiff => ({
    ...pageDiff(change),
    policyState: { before: 'explicit', after: 'explicit' },
    linkShare: { before, after, change, explanation: 'Anyone with the link' },
  });

  it.each([
    ['enabled', null, 'read', 'warning', () => m['access_plan.link_enabled']({ level: word('read') }), () => []],
    ['raised', 'read', 'edit', 'warning', () => m['access_plan.link_enabled']({ level: word('edit') }), () => []],
    ['lowered', 'edit', 'comment', 'danger', () => m['access_plan.link_lowered']({ level: word('comment') }), () => [m['access_plan.link_not_counted']()]],
    ['disabled', 'read', null, 'danger', () => m['access_plan.link_disabled'](), () => [m['access_plan.link_checked_on_approval']()]],
  ] as const)('heads a %s link with its own sentence when nobody else is counted', (change, before, after, tone, headline, lines) => {
    setLocale(locale, { reload: false });
    const card = conclude({ diff: link(change, before, after), risk: { expands: true } });
    expect(card).toMatchObject({ rule: 'C-12', tone, headline: headline() });
    expect(card.lines).toEqual(lines());
  });

  it('says so when other rows change too, and keeps the link line under a counted headline', () => {
    setLocale(locale, { reload: false });
    const diff = link('disabled', 'read', null);
    const others = { ...diff, bindings: { before: [], after: [{ principalType: 'role' as const, principalId: ROLE, level: 'edit' as const }] } };
    expect(conclude({ diff: others }).lines).toContain(m['access_plan.also_expands']());
    const counted = conclude({ diff, counts: { usersLosingRead: 1 } });
    expect(counted.rule).toBe('C-7');
    expect(counted.lines).toEqual(expect.arrayContaining([m['access_plan.link_disabled'](), m['access_plan.link_checked_on_approval']()]));
    const hidden = conclude({ diff, impact: { countsVisibility: 'admin-only' }, risk: { contracts: true } });
    expect(hidden.rule).toBe('C-10');
    expect(hidden.lines).toContain(m['access_plan.link_disabled']());
    expect(hidden.lines).not.toContain(m['access_plan.link_not_counted']());
  });

  it('does not say the same people read when leaving the permissions above drops who came in by the link', () => {
    setLocale(locale, { reload: false });
    const diff: PageDiff = { ...link('unchanged', 'read', 'read'), policyState: { before: 'inherited', after: 'explicit' } };
    for (const risk of [{}, { expands: true }, { contracts: true }]) {
      const card = conclude({ diff, risk });
      expect(card).toMatchObject({ tone: 'warning', headline: m['access_plan.link_may_close']() });
      expect(card.lines).toContain(m['access_plan.link_checked_on_approval']());
    }
    const hidden = conclude({ diff, impact: { countsVisibility: 'admin-only' } });
    expect(hidden).toMatchObject({ rule: 'C-10', tone: 'warning', headline: m['access_plan.link_may_close']() });
    expect(conclude({ diff, counts: { usersGainingRead: 1 } }).lines).toContain(m['access_plan.link_may_close']());
    const phrases = [m['access_plan.ack_link_may_close'](), m['access_plan.ack_inherit_own']()];
    expect(acknowledgementSentence(['inheritance-changes'], { view: view({ diff }), actorIsProposer: true })).toBe(
      m['access_plan.ack_sentence']({ phrases: locale === 'ja' ? phrases.join('と、') : new Intl.ListFormat('en').format(phrases) }),
    );
    expect(conclude({ diff, risk: { contracts: true } }).lines).toContain(m['access_plan.also_contracts']());
    const unlinked = conclude({ diff: { ...diff, linkShare: { before: null, after: null, change: 'unchanged', explanation: null } } });
    expect(unlinked).toMatchObject({ rule: 'C-11', tone: 'success', headline: m['access_plan.concl_no_effect'](), lines: [] });
  });

  it.each([
    ['lowered', 'edit', 'comment'],
    ['disabled', 'read', null],
  ] as const)('says the other rows too when the link is %s (AC-45)', (change, before, after) => {
    setLocale(locale, { reload: false });
    const row = (principalType: 'role' | 'user', level: 'read' | 'edit') => ({ principalType, principalId: principalType === 'role' ? ROLE : USER, level });
    const join = (parts: string[]) => (locale === 'ja' ? parts.join('と、') : new Intl.ListFormat('en').format(parts));
    const linkPhrase = change === 'lowered' ? m['access_plan.ack_link_lowered']({ level: word('comment') }) : m['access_plan.ack_link_disabled']();
    const cases = [
      [{ before: [row('role', 'edit')], after: [row('role', 'read')] }, m['access_plan.also_contracts'](), m['access_plan.ack_contracts']()],
      [{ before: [], after: [row('user', 'edit')] }, m['access_plan.others_change'](), m['access_plan.ack_others_change']()],
    ] as const;
    for (const [bindings, line, phrase] of cases) {
      const diff: PageDiff = { ...link(change, before, after), bindings: { before: [...bindings.before], after: [...bindings.after] } };
      expect(conclude({ diff }).lines).toContain(line);
      expect(acknowledgementSentence(['scope-contracts'], { view: view({ diff }), actorIsProposer: true })).toBe(
        m['access_plan.ack_sentence']({ phrases: join([linkPhrase, phrase]) }),
      );
    }
    // The server also flags a lowered user row as widening here; no row widens, so the sentence does not claim it.
    const lowered: PageDiff = { ...link(change, before, after), bindings: { before: [row('user', 'edit')], after: [row('user', 'read')] } };
    expect(acknowledgementSentence(['scope-expands', 'scope-contracts'], { view: view({ diff: lowered }), actorIsProposer: true })).toBe(
      m['access_plan.ack_sentence']({ phrases: join([linkPhrase, m['access_plan.ack_contracts']()]) }),
    );
    const widened: PageDiff = { ...link(change, before, after), bindings: { before: [row('role', 'read')], after: [row('role', 'edit')] } };
    expect(conclude({ diff: widened }).lines).toContain(m['access_plan.also_expands']());
  });

  it('does not say link holders lose access when everyone can still open the page', () => {
    setLocale(locale, { reload: false });
    const everyone = (level: 'read' | 'edit') => [{ principalType: 'role' as const, principalId: EVERYONE, level }];
    const withEveryone = (diff: PageDiff, level: 'read' | 'edit'): PageDiff => ({ ...diff, bindings: { before: [], after: everyone(level) } });
    const sentence = (diff: PageDiff) => acknowledgementSentence(['scope-contracts'], { view: view({ diff }), actorIsProposer: true });
    const cuts = [m['access_plan.link_disabled'](), m['access_plan.link_may_close']()];
    const said = (card: ReturnType<typeof conclude>) => [card.headline, ...card.lines];
    const inheriting: PageDiff['policyState'] = { before: 'explicit', after: 'inherited' };

    // As much as the link gave: nothing changes for them.
    for (const diff of [link('disabled', 'read', null), { ...link('disabled', 'read', null), policyState: inheriting }]) {
      const kept = withEveryone(diff, 'read');
      const counted = conclude({ diff: kept, counts: { usersGainingRead: 3 }, risk: { expands: true, contracts: true } });
      expect(counted.rule).toBe('C-8');
      expect(said(counted)).toContain(m['access_plan.link_kept']());
      expect(said(counted)).not.toContain(cuts[0]);
      expect(said(counted)).not.toContain(m['access_plan.also_contracts']());
      const hidden = conclude({ diff: kept, impact: { countsVisibility: 'admin-only' }, risk: { expands: true, contracts: true } });
      expect(hidden).toMatchObject({ rule: 'C-10', headline: m['access_plan.concl_direction_expands']() });
      expect(conclude({ diff: kept })).toMatchObject({ rule: 'C-12', tone: 'warning', headline: m['access_plan.link_kept']() });
      expect(sentence(kept)).toBe(m['access_plan.ack_sentence']({ phrases: m['access_plan.ack_link_changes']() }));
    }

    // Less than the link gave: they keep what everyone has.
    const reduced = withEveryone(link('disabled', 'edit', null), 'read');
    expect(conclude({ diff: reduced })).toMatchObject({ rule: 'C-12', headline: m['access_plan.link_lowered']({ level: word('read') }) });
    expect(sentence(reduced)).toBe(m['access_plan.ack_sentence']({ phrases: m['access_plan.ack_link_lowered']({ level: word('read') }) }));
    expect(conclude({ diff: withEveryone(link('lowered', 'edit', 'read'), 'edit') }).headline).toBe(m['access_plan.link_kept']());
    expect(conclude({ diff: withEveryone(link('lowered', 'edit', 'comment'), 'read') }).headline).toBe(
      m['access_plan.link_lowered']({ level: word('comment') }),
    );

    // A lower link under other permissions does not carry over who came in by it.
    const forgotten: PageDiff = { ...link('lowered', 'edit', 'read'), policyState: inheriting };
    expect(conclude({ diff: forgotten }).headline).toBe(m['access_plan.link_may_close']());
    expect(sentence(forgotten)).toBe(m['access_plan.ack_sentence']({ phrases: m['access_plan.ack_link_may_close']() }));
    expect(conclude({ diff: withEveryone(forgotten, 'read') }).headline).toBe(m['access_plan.link_lowered']({ level: word('read') }));

    // Nor does a higher one.
    const raised: PageDiff = { ...link('raised', 'read', 'edit'), policyState: inheriting };
    expect(conclude({ diff: raised }).lines).toContain(m['access_plan.link_may_close']());
    expect(acknowledgementSentence(['scope-expands'], { view: view({ diff: raised }), actorIsProposer: true })).toContain(
      m['access_plan.ack_link_may_close'](),
    );
    expect(said(conclude({ diff: withEveryone(raised, 'read') }))).not.toContain(m['access_plan.link_may_close']());

    // The same link under other permissions drops who came in by it, which cuts nobody off either.
    const moved = withEveryone({ ...link('unchanged', 'read', 'read'), policyState: inheriting }, 'read');
    for (const card of [conclude({ diff: moved }), conclude({ diff: moved, impact: { countsVisibility: 'admin-only' } })]) {
      expect(said(card)).not.toContain(cuts[1]);
    }
    expect(acknowledgementSentence(['inheritance-changes'], { view: view({ diff: moved }), actorIsProposer: true })).not.toContain(
      m['access_plan.ack_link_may_close'](),
    );
  });

  it('names the link and its level in the confirmation', () => {
    setLocale(locale, { reload: false });
    const sentence = (diff: PageDiff, required: 'scope-expands' | 'scope-contracts', over: ViewOptions = {}) =>
      acknowledgementSentence([required], { view: view({ diff, ...over }), actorIsProposer: true });
    const phrase = (phrases: string) => m['access_plan.ack_sentence']({ phrases });
    const join = (parts: string[]) => (locale === 'ja' ? parts.join('と、') : new Intl.ListFormat('en').format(parts));

    expect(sentence(link('enabled', null, 'comment'), 'scope-expands')).toBe(phrase(m['access_plan.ack_link']({ level: word('comment') })));
    expect(sentence(link('raised', 'read', 'edit'), 'scope-expands', { counts: { usersGainingRead: 2 } })).toBe(
      phrase(join([m['access_plan.ack_gain']({ people: m['access_plan.people']({ n: 2 }) }), m['access_plan.ack_link']({ level: word('edit') })])),
    );
    expect(sentence(link('disabled', 'read', null), 'scope-contracts')).toBe(phrase(m['access_plan.ack_link_disabled']()));
    expect(sentence(link('lowered', 'edit', 'read'), 'scope-contracts', { counts: { usersLosingRead: 1 } })).toBe(
      phrase(join([m['access_plan.ack_lose']({ people: m['access_plan.people_one']() }), m['access_plan.ack_link_lowered']({ level: word('read') })])),
    );
  });
});

describe('people who can no longer manage (AC-41)', () => {
  it('adds their number to the counted conclusions and turns the gaining, unchanged and link ones red', () => {
    setLocale('ja', { reload: false });
    const line = m['access_plan.losing_manage']({ n: 2 });
    const cases: Array<[ViewOptions, string, string]> = [
      [{ counts: { usersLosingRead: 1, usersGainingRead: 1 } }, 'C-6', 'warning'],
      [{ counts: { usersLosingRead: 1 } }, 'C-7', 'danger'],
      [{ counts: { usersGainingRead: 1 } }, 'C-8', 'danger'],
      [{ risk: { contracts: true } }, 'C-9', 'danger'],
      [{ risk: { expands: true } }, 'C-9', 'danger'],
      [{ diff: pageDiff('enabled') }, 'C-12', 'danger'],
    ];
    for (const [options, rule, tone] of cases) {
      const card = conclude({ ...options, counts: { ...options.counts, usersLosingManage: 2 } });
      expect(card).toMatchObject({ rule, tone });
      expect(card.lines).toContain(line);
    }
    expect(conclude({ counts: { usersGainingRead: 1 } }).lines.join()).not.toContain(m['access_plan.losing_manage']({ n: 0 }));
  });
});

describe('mergeBindingRows', () => {
  it('joins the sides per principal, orders them and marks a missing row by kind', () => {
    setLocale('ja', { reload: false });
    const rows = mergeBindingRows(
      {
        before: [
          { principalType: 'role', principalId: EVERYONE, level: 'manage' },
          { principalType: 'user', principalId: USER, level: 'read' },
        ],
        after: [
          { principalType: 'linkClaimant', principalId: '*', level: 'read' },
          { principalType: 'role', principalId: ROLE, level: 'manage' },
          { principalType: 'user', principalId: USER, level: 'read' },
        ],
      },
      view(),
    );
    expect(rows.map((row) => row.key)).toEqual([`role:${EVERYONE}`, `role:${ROLE}`, `user:${USER}`, 'linkClaimant:*']);
    expect(rows.map((row) => row.direction)).toEqual(['down', 'up', 'same', 'up']);
    expect(rows[0].afterText).toBe(m['edit.page_access.level_none']());
    const gone = mergeBindingRows({ before: [{ principalType: 'user', principalId: USER, level: 'read' }], after: [] }, view());
    expect(gone[0].afterText).toBe(m['access_plan.unspecified']());
    const blocked = mergeBindingRows({ before: [], after: [{ principalType: 'user', principalId: USER, level: 'none' }] }, view());
    // No colour claims a direction when one side of a user row is "not set" (AC-41).
    expect(blocked[0]).toMatchObject({ direction: 'changed', beforeText: m['access_plan.unspecified']() });
    expect(gone[0].direction).toBe('changed');
  });
});

describe('pages', () => {
  const pages = (paths: string[]) => paths.map((path, index) => ({ pageId: String(index).padStart(24, '0'), path }));

  it('groups by the folder under the base, keeps the base group open and folds big groups', () => {
    setLocale('ja', { reload: false });
    const folders = groupPagesByFolder(
      pages(['/founders/mtg/a', '/founders/mtg/b', '/founders/mtg/c', '/founders/', '/founders/start', '/founders/loan/TODO']),
      '/founders/',
    );
    expect(folders.map((folder) => [folder.folder, folder.pages.length, folder.open])).toEqual([
      ['/founders/', 2, true],
      ['/founders/loan/', 1, true],
      ['/founders/mtg/', 3, false],
    ]);
    expect(folders[0].pages.map((page) => page.label)).toEqual([m['access_plan.this_page'](), 'start']);
    expect(folders[2].pages[0].label).toBe('a');
    expect(groupPagesByFolder(pages(['/a/x', '/a/y', '/a/z']), '/')[0].open).toBe(true);
  });

  it('heads the section by the governed count, the shown and hidden pages, or as partial', () => {
    setLocale('ja', { reload: false });
    const section = (impact: Partial<PlanView['impact']>, over: Partial<PlanView['impact']['counts']> = {}, kind: PlanKind = 'page-policy.replace') =>
      pagesSection(view({ impact, counts: over }), kind);
    const shown = pages(['/founders/a', '/founders/b']);
    expect(section({ pages: shown }, { governedPageCount: 14 })?.heading).toBe(m['access_plan.pages_heading']({ n: 14 }));
    const nonAdmin = view({ impact: { pages: shown, hiddenCount: 3 } });
    nonAdmin.impact.counts.governedPageCount = null;
    expect(pagesSection(nonAdmin, 'page-policy.replace')?.heading).toBe(m['access_plan.pages_heading']({ n: 5 }));
    nonAdmin.impact.displayTruncated = true;
    expect(pagesSection(nonAdmin, 'page-policy.replace')).toMatchObject({
      heading: m['access_plan.pages_heading_partial'](),
      partial: true,
      hiddenCount: 3,
    });
    expect(section({ pages: shown }, { governedPageCount: 12, pageUserPairsGainingRead: 12 }, 'membership.add')?.heading).toBe(
      m['access_plan.pages_heading_gaining'](),
    );
    expect(section({ pages: shown }, { governedPageCount: 12, pageUserPairsLosingRead: 12 }, 'membership.remove')?.heading).toBe(
      m['access_plan.pages_heading_losing'](),
    );
    expect(section({}, { governedPageCount: 0 })).toBeNull();
    expect(section({ pages: shown }, { governedPageCount: 2, retainedChildAnchorCount: 2 })?.retainedChildAnchorCount).toBe(2);
  });
});

describe('acknowledgementSentence', () => {
  it('omits the proposer phrase for the reader who is also the approver, and keeps it alone when there is no approver phrase', () => {
    setLocale('ja', { reload: false });
    const input = { view: view(), actorIsProposer: true };
    const own = m['access_plan.ack_approver_loses_manage']();
    expect(acknowledgementSentence([], input)).toBeNull();
    expect(acknowledgementSentence(['approver-loses-manage', 'proposer-loses-manage'], input)).toBe(m['access_plan.ack_sentence']({ phrases: own }));
    expect(acknowledgementSentence(['proposer-loses-manage'], input)).toBe(m['access_plan.ack_sentence']({ phrases: own }));
    expect(acknowledgementSentence(['proposer-loses-manage'], { ...input, actorIsProposer: false })).toContain(m['access_plan.ack_proposer_loses_manage']());
  });

  it('joins the phrases into one English sentence', () => {
    setLocale('en', { reload: false });
    const sentence = acknowledgementSentence(['scope-contracts', 'inheritance-changes'], {
      view: view({ counts: { usersLosingRead: 1 } }),
      actorIsProposer: true,
    });
    expect(sentence).toBe('I understand that 1 person will lose read access and later changes above will no longer apply here.');
  });
});

describe('reviewFingerprint', () => {
  const review = (options: ViewOptions = {}, required: string[] = ['scope-expands', 'inheritance-changes']) => ({
    ...view(options),
    requiredAcknowledgements: required,
  });

  it('ignores the evaluation time and the order of acknowledgements and pages, and notices every other change', () => {
    const page = (pageId: string, path: string) => ({ pageId, path });
    const base = review({ impact: { pages: [page('1'.repeat(24), '/a'), page('2'.repeat(24), '/b')] } });
    const same = review({ impact: { evaluatedAt: '2026-02-02T00:00:00.000Z', pages: [page('2'.repeat(24), '/b'), page('1'.repeat(24), '/a')] } }, [
      'inheritance-changes',
      'scope-expands',
    ]);
    expect(reviewFingerprint(same)).toBe(reviewFingerprint(base));
    const pages = base.impact.pages;
    for (const changed of [
      review({ impact: { pages } }, ['scope-expands']),
      review({ impact: { pages }, counts: { usersGainingRead: 1 } }),
      review({ impact: { pages: [pages[0]] } }),
      review({ impact: { pages: [pages[0], page('2'.repeat(24), '/c')] } }),
      review({ impact: { pages, hiddenCount: 1 } }),
      review({ impact: { pages, unstable: true } }),
      review({ impact: { pages }, approvable: false }),
      review({ impact: { pages }, diff: pageDiff('enabled') }),
    ])
      expect(reviewFingerprint(changed)).not.toBe(reviewFingerprint(base));
  });
});

describe('words', () => {
  // `MANAGE` is banned as the code word; the level name "Manage" / "manage access" is what the screen calls it.
  const BANNED = [/MANAGE/, /policy/i, /anchor/i, /plan/i, /operation/i, /command/i];

  it.each([
    ['ja', ja],
    ['en', en],
  ])('keeps internal words out of the %s messages of the screen', (_locale, messages) => {
    const values = Object.entries(messages as Record<string, string>).filter(
      ([key]) => key.startsWith('access_plan.') || key.startsWith('notifications.access_plan_'),
    );
    expect(values.length).toBeGreaterThan(100);
    for (const [key, value] of values) {
      const words = value.replace(/\{[^}]*\}/g, '');
      for (const banned of BANNED) expect(`${key}: ${words}`.slice(key.length + 2)).not.toMatch(banned);
    }
  });

  it('answers a refusal in words, never with its code', () => {
    setLocale('ja', { reload: false });
    for (const code of ['REVIEW_STALE', 'RATE_LIMITED', 'PAGE_NOT_GRANTED', 'SOMETHING_NEW']) expect(refusalText(code)).not.toContain(code);
  });
});

describe('a user page switching between the default and its own permissions', () => {
  const switching = (path: string, after: 'read' | null): PageDiff => ({
    ...(pageDiff() as PageDiff),
    path,
    policyState: { before: 'explicit', after: 'inherited' },
    inheritedSource: { before: null, after: { policyId: ROLE, kind: 'root', path: null } },
    bindings: { before: [], after: [{ principalType: 'user', principalId: USER, level: 'manage' }] },
    linkShare: { before: 'read', after, change: after === null ? 'disabled' : 'unchanged', explanation: null },
  });
  const names = { [USER]: { name: 'Alice', username: 'alice' } };

  it('drops the record only when the new permissions share no link', () => {
    expect(claimsRetire(switching('/user/alice', 'read'), names)).toBe(false);
    expect(claimsRetire(switching('/user/alice', null), names)).toBe(true);
  });

  it('judges the other direction by the side that follows the default', () => {
    const individualizing = (after: 'read' | null): PageDiff => ({
      ...switching('/user/alice', after),
      policyState: { before: 'inherited', after: 'explicit' },
      inheritedSource: { before: { policyId: ROLE, kind: 'root', path: null }, after: null },
      bindings: { before: [{ principalType: 'user', principalId: USER, level: 'manage' }], after: [] },
    });
    expect(claimsRetire(individualizing('read'), names)).toBe(false);
    expect(claimsRetire(individualizing(null), names)).toBe(true);
  });

  it('keeps the usual rule for a page below the home and for any other page', () => {
    expect(claimsRetire(switching('/user/alice/notes', 'read'), names)).toBe(true);
    expect(claimsRetire(switching('/team', 'read'), names)).toBe(true);
  });
});
