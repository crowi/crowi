// review-document.workflow.js の縮退 fail-closed / preexisting 蓄積 / 構造化 findings の
// 駆動テスト。workflow は top-level await と `return` を含むので import できない —
// AsyncFunction で構築し、label でディスパッチする fake agent で driver を実走させる。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const WORKFLOW = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'review-document.workflow.js')
const SOURCE = readFileSync(WORKFLOW, 'utf8').replace(/^export const meta =/m, 'const meta =')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

function fakeAgent(handlers, calls) {
  return async (prompt, opts = {}) => {
    calls.push({ prompt, label: opts.label || '', model: opts.model })
    for (const [prefix, handler] of handlers) {
      if ((opts.label || '').startsWith(prefix)) return typeof handler === 'function' ? handler(prompt, opts) : handler
    }
    return null
  }
}

const noop = () => {}
const runParallel = async (thunks) => Promise.all(thunks.map((t) => t().catch(() => null)))

async function run(args, handlers) {
  const calls = []
  const driver = new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', 'budget', 'workflow', SOURCE)
  const result = await driver(JSON.stringify(args), fakeAgent(handlers, calls), runParallel, null, noop, noop, null, null)
  return { result, calls }
}

const ok = (data) => ({ status: 'ok', data })
const review = (verdict, blocking = [], preexisting = []) => ({ verdict, blocking, preexisting, notes: null })
const REVIEW_ONLY_ARGS = { reviewOnly: true, docPath: 'some-spec.md', outputType: 'spec', slug: 'x', critical: true }
// spec + critical: lenses = root-cause / red-team / coverage / implementability + claude-critical (5 本)

test('healthy round: OK with structured findings and per-lens provenance', async () => {
  const { result } = await run(REVIEW_ONLY_ARGS, [
    ['codex:review_root-cause_1', ok(review('OK', [], ['p-shared']))],
    ['codex:review_red-team_1', ok(review('OK'))],
    ['codex:review_coverage_1', ok(review('OK'))],
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ])
  assert.equal(result.status, 'OK')
  assert.deepEqual(result.preexisting, ['p-shared'])
  assert.deepEqual(result.findings, [{ lens: 'root-cause', category: 'preexisting', text: 'p-shared' }])
  assert.equal(result.reviewStats.lensesPlanned, 5)
  assert.equal(result.reviewStats.viaFallback, 0)
  assert.equal(result.reviewStats.deadLenses, 0, 'a mislabeled fake would silently kill a lens')
})

test('findings classify mustFix vs carryForward and dedup within a lens', async () => {
  const { result } = await run(REVIEW_ONLY_ARGS, [
    ['codex:review_root-cause_1', ok(review('ISSUES', ['b1', 'b1']))],
    ['codex:review_red-team_1', ok(review('OK'))],
    ['codex:review_coverage_1', ok(review('ISSUES', ['gap-1']))],
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ])
  assert.equal(result.status, 'ISSUES')
  const mustFix = result.findings.filter((f) => f.category === 'mustFix')
  const carry = result.findings.filter((f) => f.category === 'carryForward')
  assert.deepEqual(mustFix, [{ lens: 'root-cause', category: 'mustFix', text: 'b1' }], 'duplicates collapse')
  assert.deepEqual(carry, [{ lens: 'coverage', category: 'carryForward', text: 'gap-1' }])
})

test('a round where 3+ lenses ran without an independent codex verdict is DEGRADED, not OK', async () => {
  const degradedHandlers = [
    ['codex:review_root-cause_1', { status: 'codex_unavailable' }],
    ['codex:review_red-team_1', { status: 'codex_unavailable' }],
    ['codex:review_coverage_1', { status: 'codex_unavailable' }],
    ['codex:review_implementability_1', ok(review('OK'))],
    // fallback (Claude) は 3 lens とも生きて OK を返す — それでも独立判定は 2 本しかない
    ['review:x:root-cause#1', review('OK')],
    ['review:x:red-team#1', review('OK')],
    ['review:x:coverage#1', review('OK')],
    ['review:x:claude-critical#1', review('OK')],
  ]
  const { result } = await run(REVIEW_ONLY_ARGS, degradedHandlers)
  assert.equal(result.status, 'DEGRADED')
  assert.equal(result.reason, 'codex_degraded_this_round')
  assert.equal(result.reviewStats.viaFallback, 3)
  assert.equal(result.reviewStats.deadLenses, 0)

  const accepted = await run({ ...REVIEW_ONLY_ARGS, acceptFallback: true }, degradedHandlers)
  assert.equal(accepted.result.status, 'OK', 'acceptFallback overrides fail-closed explicitly')
})

test('dead lenses (codex AND fallback both failed) count toward degradation', async () => {
  const { result } = await run(REVIEW_ONLY_ARGS, [
    // root-cause / red-team / coverage: glue も fallback も死ぬ (fake は未登録 label に null)
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ])
  assert.equal(result.status, 'DEGRADED')
  assert.equal(result.reviewStats.deadLenses, 3)
  assert.equal(result.reviewStats.lensesReturned, 2)
})

test('claude-critical lens is classified by its underlying key, not forced mustFix by the claude- prefix (F10 regression)', async () => {
  // spec: claudeCriticalLens = lenses[1] = red-team, which IS in spec's MUST_FIX_LENSES — must stay mustFix.
  const { result: specResult } = await run(REVIEW_ONLY_ARGS, [
    ['codex:review_root-cause_1', ok(review('OK'))],
    ['codex:review_red-team_1', ok(review('OK'))],
    ['codex:review_coverage_1', ok(review('OK'))],
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('ISSUES', ['spec-claude-finding'])],
  ])
  const specFinding = specResult.findings.find((f) => f.text === 'spec-claude-finding')
  assert.equal(specFinding.lens, 'claude-red-team')
  assert.equal(specFinding.category, 'mustFix', 'red-team is mustFix for spec, so claude-red-team must stay mustFix')

  // rfc: claudeCriticalLens = lenses[1] = completeness, which is NOT in rfc's MUST_FIX_LENSES — must be carryForward.
  const RFC_REVIEW_ONLY_ARGS = { reviewOnly: true, docPath: 'some-rfc.md', outputType: 'rfc', slug: 'x', critical: true }
  const { result: rfcResult } = await run(RFC_REVIEW_ONLY_ARGS, [
    ['codex:review_approach_1', ok(review('OK'))],
    ['codex:review_completeness_1', ok(review('OK'))],
    ['codex:review_quality_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('ISSUES', ['rfc-claude-finding'])],
  ])
  const rfcFinding = rfcResult.findings.find((f) => f.text === 'rfc-claude-finding')
  assert.equal(rfcFinding.lens, 'claude-completeness')
  assert.equal(
    rfcFinding.category,
    'carryForward',
    'completeness is not mustFix for rfc, so claude-completeness must not be forced mustFix by the claude- prefix',
  )
})

test('write loop accumulates preexisting and findings across rounds (not just the final round)', async () => {
  const writeResult = ok({
    wrote: true,
    docPath: '.feature-state/specs/feature-x.md',
    rfcNumber: null,
    summary: 'wrote',
    blockedReason: null,
    residualOpenQuestions: [],
    rebutted: [],
  })
  const { result } = await run(
    { slug: 'x', title: 'X', outputType: 'spec', briefPath: 'brief.md', maxReviewAttempts: 2 },
    [
      ['codex:write', writeResult],
      // round 1: root-cause が blocking + preexisting p1 → revise へ
      ['codex:review_root-cause_1', ok(review('ISSUES', ['fix-me'], ['p1']))],
      ['codex:review_red-team_1', ok(review('OK'))],
      ['codex:review_coverage_1', ok(review('OK'))],
      ['codex:review_implementability_1', ok(review('OK'))],
      ['codex:revise_1', writeResult],
      // round 2: 全部 OK・red-team が p2 を報告 → APPROVED
      ['codex:review_root-cause_2', ok(review('OK'))],
      ['codex:review_red-team_2', ok(review('OK', [], ['p2']))],
      ['codex:review_coverage_2', ok(review('OK'))],
      ['codex:review_implementability_2', ok(review('OK'))],
      ['finalize:x', { ready: true, blockedReason: null }],
    ],
  )
  assert.equal(result.status, 'DONE')
  assert.deepEqual(result.preexisting.sort(), ['p1', 'p2'], 'round-1 preexisting must survive to the end')
  assert.ok(result.findings.some((f) => f.category === 'mustFix' && f.text === 'fix-me'))
  assert.ok(result.findings.some((f) => f.category === 'preexisting' && f.text === 'p1'))
  assert.ok(result.findings.some((f) => f.category === 'preexisting' && f.text === 'p2'))
})

test('the frontier tiers run only when escalated, on the critical red-team lens of the deciding round', async () => {
  const tierOf = (calls, label) => (calls.find((c) => c.label === `codex:${label}`)?.prompt.match(/--tier (\w+)/) || [])[1]
  const okRound = [
    ['codex:review_root-cause_1', ok(review('OK'))],
    ['codex:review_red-team_1', ok(review('OK'))],
    ['codex:review_coverage_1', ok(review('OK'))],
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ]
  const critical = await run(REVIEW_ONLY_ARGS, okRound)
  assert.equal(critical.result.reviewStats.deadLenses, 0, 'a mislabeled fake would silently kill a lens')
  assert.ok(!critical.calls.some((c) => /--tier astra/.test(c.prompt)), 'critical alone never reaches the frontier tier')
  assert.ok(!critical.calls.some((c) => c.model === 'fable'), 'critical alone never reaches the frontier claude model')
  const escalated = await run({ ...REVIEW_ONLY_ARGS, escalate: true }, okRound)
  assert.equal(escalated.result.reviewStats.deadLenses, 0)
  assert.deepEqual(
    escalated.calls.filter((c) => /--tier astra/.test(c.prompt)).map((c) => c.label),
    ['codex:review_red-team_1'],
    'a review-only pass is the deciding round',
  )
  assert.deepEqual(
    escalated.calls.filter((c) => c.model === 'fable').map((c) => c.label),
    ['review:x:claude-critical#1'],
  )
  assert.equal(tierOf(escalated.calls, 'review_root-cause_1'), 'terra', 'the other lenses keep their tier')
  const plain = await run({ ...REVIEW_ONLY_ARGS, critical: false }, okRound)
  assert.equal(plain.result.reviewStats.deadLenses, 0)
  assert.ok(!plain.calls.some((c) => /--tier astra/.test(c.prompt)), 'never without critical')
})

test('for an RFC the frontier tier follows the critical lens, which is completeness', async () => {
  const { result, calls } = await run({ ...REVIEW_ONLY_ARGS, outputType: 'rfc', escalate: true }, [
    ['codex:review_approach_1', ok(review('OK'))],
    ['codex:review_completeness_1', ok(review('OK'))],
    ['codex:review_quality_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ])
  assert.equal(result.reviewStats.deadLenses, 0, 'a mislabeled fake would silently kill a lens')
  assert.deepEqual(
    calls.filter((c) => /--tier astra/.test(c.prompt)).map((c) => c.label),
    ['codex:review_completeness_1'],
  )
})

// ---- convergence: diff re-reviews, the stall judge, revising an existing doc ----

const SPEC = '.feature-state/specs/feature-x.md'
const WROTE = ok({ wrote: true, docPath: SPEC, rfcNumber: null, summary: 'w', blockedReason: null, residualOpenQuestions: [], rebutted: [] })
const LOOP_ARGS = { slug: 'x', title: 'X', outputType: 'spec', briefPath: 'brief.md', maxReviewAttempts: 2 }
const isReReview = (prompt) => /RE-REVIEW/.test(prompt)
// 'codex:review_red-team_2' -> lens 'red-team', round '2' ('judged' for the verify round after the judge)
const lensOf = (label) => label.slice('codex:review_'.length, label.lastIndexOf('_'))
const roundOf = (label) => label.slice(label.lastIndexOf('_') + 1)
const NO_RULINGS = { rulings: [], summary: 'none' }
// `lensFn(lens, round, prompt)` answers every codex lens; `extra` handlers win over the defaults.
function loop(lensFn, extra = []) {
  return [
    ...extra,
    ['codex:write', WROTE],
    ['codex:revise_', WROTE],
    ['snapshot:', { ok: true, note: '' }],
    ['restore:', { ok: true, note: '' }],
    ['reopen:', { ok: true, note: '' }],
    ['finalize:', { ready: true, blockedReason: null }],
    ['judge:', NO_RULINGS],
    ['codex:review_', (prompt, opts) => ok(lensFn(lensOf(opts.label), roundOf(opts.label), prompt))],
  ]
}
// red-team keeps one finding; on a re-review it is reported as still unresolved.
const redTeamPersists = (text = 'red-team finding') => (lens, _round, prompt) =>
  lens === 'red-team' ? review('ISSUES', [isReReview(prompt) ? `[unresolved] ${text}` : text]) : review('OK')
const labels = (calls) => calls.map((c) => c.label)
const promptOf = (calls, label) => calls.find((c) => c.label === label)?.prompt

test('after a revision every lens re-reviews the diff, with its own earlier findings', async () => {
  const { result, calls } = await run(
    { ...LOOP_ARGS, maxReviewAttempts: 3 },
    loop((lens, round) => (lens === 'red-team' && round === '1' ? review('ISSUES', ['the lock is taken too late']) : review('OK'))),
  )
  assert.equal(result.status, 'DONE')
  assert.doesNotMatch(promptOf(calls, 'codex:review_red-team_1'), /RE-REVIEW/, 'the first read is a full read')
  const second = promptOf(calls, 'codex:review_red-team_2')
  assert.match(second, /RE-REVIEW/)
  assert.match(second, /diff -u '\.reviews\/codex-runs\/x\/revise_1\/before\.md' '\.feature-state\/specs\/feature-x\.md'/)
  assert.match(second, /Your findings on the earlier text:\n- the lock is taken too late/)
  assert.match(second, /"\[unresolved\] "/)
  assert.doesNotMatch(second, /SETTLED/, 'a finding the reviser says it fixed is not settled until the re-review agrees')
  assert.match(promptOf(calls, 'codex:review_coverage_2'), /RE-REVIEW/, 'a lens that was fine also reads only the change')
  const snap = labels(calls).indexOf('snapshot:x#1')
  assert.ok(snap !== -1 && snap < labels(calls).indexOf('codex:revise_1'), 'the snapshot is taken before the revision')
})

test('an untagged finding in a re-review is deferred, does not block and is not a finding', async () => {
  const { result, calls } = await run(
    { ...LOOP_ARGS, maxReviewAttempts: 3 },
    loop((lens, round) => {
      if (lens !== 'red-team') return review('OK')
      return review('ISSUES', [round === '1' ? 'first problem' : 'another long-tail thought'])
    }),
  )
  assert.equal(result.status, 'DONE')
  assert.deepEqual(result.deferred, ['[red-team] another long-tail thought'])
  assert.ok(!result.findings.some((f) => f.text === 'another long-tail thought'))
  assert.equal(labels(calls).filter((l) => l.startsWith('codex:revise_')).length, 1)
})

test('a tag after a list marker, in bold or in another case still blocks', async () => {
  const { result } = await run(
    { ...LOOP_ARGS, judgeOnStall: false },
    loop((lens, _round, prompt) =>
      lens === 'red-team' ? review('ISSUES', [isReReview(prompt) ? '- **[Unresolved]** the lock is still late' : 'the lock is late']) : review('OK'),
    ),
  )
  assert.equal(result.status, 'NEEDS_WORK')
  assert.deepEqual(result.blocking, ['- **[Unresolved]** the lock is still late'])
})

test('without a confirmed snapshot the next round reads the text afresh', async () => {
  const { result, calls } = await run(
    { ...LOOP_ARGS, maxReviewAttempts: 3 },
    loop((lens, round) => (lens === 'red-team' && round === '1' ? review('ISSUES', ['b']) : review('OK')), [['snapshot:', null]]),
  )
  assert.equal(result.status, 'DONE')
  assert.doesNotMatch(promptOf(calls, 'codex:review_red-team_2'), /RE-REVIEW/)
})

test('a must-fix count that does not go down stops the loop as not converging', async () => {
  const { result, calls } = await run({ ...LOOP_ARGS, maxReviewAttempts: 4, judgeOnStall: false }, loop(redTeamPersists()))
  assert.equal(result.status, 'NEEDS_WORK')
  assert.equal(result.notConverging, true)
  assert.deepEqual(result.mustFixCounts, [1, 1])
  assert.equal(labels(calls).filter((l) => l.startsWith('codex:revise_')).length, 1, 'stops after round 2 instead of spending all 4')
  assert.ok(!labels(calls).some((l) => l.startsWith('judge:')), 'judgeOnStall: false keeps the stop without a judge')
})

test('a stalled loop is ended by one judge on fable, and its rulings are applied once', async () => {
  const judge = (prompt) => {
    assert.match(prompt, /REMAINING FINDINGS:\n1\. \[red-team\] \[unresolved\] red-team finding/)
    return { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'take the lock before the read' }], summary: 's' }
  }
  const persists = redTeamPersists()
  const { result, calls } = await run(
    LOOP_ARGS,
    loop((lens, round, prompt) => (round === 'judged' ? review('OK') : persists(lens, round, prompt)), [['judge:', judge]]),
  )
  assert.equal(result.status, 'DONE')
  const judges = calls.filter((c) => c.label.startsWith('judge:'))
  assert.equal(judges.length, 1)
  assert.equal(judges[0].model, 'fable')
  const ran = labels(calls)
  const snap = ran.indexOf('snapshot:x#judged')
  const rev = ran.indexOf('codex:revise_judged')
  assert.ok(snap !== -1 && snap < rev, `the judged revision is preceded by a snapshot (ran: ${ran.join(', ')})`)
  assert.match(calls[rev].prompt, /- fix: take the lock before the read/)
  const verify = promptOf(calls, 'codex:review_red-team_judged')
  assert.match(verify, /RE-REVIEW/)
  assert.match(verify, /--tier sol/, 'the verify round decides the verdict')
  assert.doesNotMatch(verify, /"\[unresolved\] "/, 'after the judge an earlier finding cannot be raised again')
  assert.match(verify, /ruled fix: \[unresolved\] red-team finding/)
  assert.match(verify, /had to apply these rulings of the judge:\n- fix: take the lock before the read/)
  assert.equal(result.judged.rulings[0].ruling, 'fix')
  assert.ok(!calls.some((c) => c.model === 'fable' && !c.label.startsWith('judge:')), 'no lens reaches fable without escalate')
})

test('findings the judge rejects are settled without another revision', async () => {
  const { result, calls } = await run(
    LOOP_ARGS,
    loop(redTeamPersists(), [['judge:', { rulings: [{ index: 1, ruling: 'reject', reason: 'out of scope', instruction: '' }], summary: 's' }]]),
  )
  assert.equal(result.status, 'DONE')
  assert.ok(!labels(calls).includes('codex:revise_judged'), 'nothing to apply')
  assert.equal(result.judged.rulings[0].ruling, 'reject')
})

test('only a product decision reaches a person, and the rest is still applied', async () => {
  const { result, calls } = await run(
    LOOP_ARGS,
    loop(
      (lens, round, prompt) => {
        if (round === 'judged' || lens !== 'red-team') return review('OK')
        const t = (s) => (isReReview(prompt) ? `[unresolved] ${s}` : s)
        return review('ISSUES', [t('who sees the draft'), t('double save')])
      },
      [
        [
          'judge:',
          {
            rulings: [
              { index: 1, ruling: 'human', reason: 'whether members see the draft is a product decision', instruction: '' },
              { index: 2, ruling: 'test', reason: 'real', instruction: 'AC-9: a second save does not duplicate the row' },
            ],
            summary: 's',
          },
        ],
      ],
    ),
  )
  assert.equal(result.status, 'NEEDS_WORK')
  assert.deepEqual(result.needsHuman, ['[red-team] [unresolved] who sees the draft — whether members see the draft is a product decision'])
  const rev = promptOf(calls, 'codex:revise_judged')
  assert.match(rev, /- test: AC-9: a second save does not duplicate the row/)
  assert.doesNotMatch(rev, /who sees the draft/)
})

test('a judge that does not answer is retried once on the session model, then every finding goes to a person', async () => {
  const { result, calls } = await run(LOOP_ARGS, loop(redTeamPersists(), [['judge:', null]]))
  assert.deepEqual(labels(calls).filter((l) => l.startsWith('judge:')), ['judge:x', 'judge:x:retry'])
  assert.equal(calls.find((c) => c.label === 'judge:x:retry').model, undefined)
  assert.equal(result.status, 'NEEDS_WORK')
  assert.equal(result.needsHuman.length, 1)
})

test('after the judge a lens can block a ruling the document does not reflect', async () => {
  const persists = redTeamPersists('lock')
  const { result } = await run(
    LOOP_ARGS,
    loop(
      (lens, round, prompt) =>
        round === 'judged'
          ? lens === 'red-team'
            ? review('ISSUES', ['[unapplied] fix: take the lock first'])
            : review('OK')
          : persists(lens, round, prompt),
      [['judge:', { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'take the lock first' }], summary: 's' }]],
    ),
  )
  assert.equal(result.status, 'NEEDS_WORK')
  assert.deepEqual(result.needsHuman, ['after the judge: [unapplied] fix: take the lock first'])
})

test('a judged revision that did not write is restored and not approved', async () => {
  const { result, calls } = await run(
    LOOP_ARGS,
    loop(redTeamPersists(), [
      ['judge:', { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'x' }], summary: 's' }],
      ['codex:revise_judged', ok({ wrote: false, docPath: SPEC, rfcNumber: null, summary: null, blockedReason: 'declined', residualOpenQuestions: [], rebutted: [] })],
    ]),
  )
  assert.equal(result.status, 'NEEDS_WORK')
  assert.match(result.reason, /did not write \(declined\)/)
  assert.ok(labels(calls).includes('restore:x#judged'))
  const failed = await run(
    LOOP_ARGS,
    loop(redTeamPersists(), [
      ['judge:', { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'x' }], summary: 's' }],
      ['codex:revise_judged', null],
      ['revise:x#judged', null],
      ['restore:', { ok: false, note: 'no such file' }],
    ]),
  )
  assert.equal(failed.result.status, 'FAILED')
  assert.match(failed.result.reason, /could not be restored/)
})

test('a stage that writes nothing twice is handed to the Claude fallback', async () => {
  const nothing = ok({ wrote: false, docPath: null, rfcNumber: null, summary: null, blockedReason: 'declined', residualOpenQuestions: [], rebutted: [] })
  const { result, calls } = await run(
    LOOP_ARGS,
    loop(redTeamPersists(), [
      ['judge:', { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'x' }], summary: 's' }],
      ['codex:revise_judged', nothing],
      ['revise:x#judged', { wrote: true, docPath: SPEC, rfcNumber: null, summary: null, blockedReason: null, residualOpenQuestions: [], rebutted: [] }],
    ]),
  )
  assert.equal(labels(calls).filter((l) => l.startsWith('codex:revise_judged')).length, 2)
  assert.ok(labels(calls).includes('revise:x#judged'))
  assert.ok(!labels(calls).includes('restore:x#judged'))
  assert.ok(result.codexFallbacks.some((f) => f.stage === 'revise_judged' && /wrote nothing twice: declined/.test(f.reason)))
})

test('a degraded verify round after the judge is DEGRADED, never DONE', async () => {
  const persists = redTeamPersists()
  const { result } = await run(
    LOOP_ARGS,
    loop(persists, [
      ['judge:', { rulings: [{ index: 1, ruling: 'fix', reason: 'real', instruction: 'x' }], summary: 's' }],
      ['codex:review_root-cause_judged', { status: 'codex_unavailable' }],
      ['codex:review_coverage_judged', { status: 'codex_unavailable' }],
      ['review:x:root-cause#judged', review('OK')],
      ['review:x:coverage#judged', review('OK')],
      ['codex:review_red-team_judged', ok(review('OK'))],
      ['codex:review_implementability_judged', ok(review('OK'))],
    ]),
  )
  assert.equal(result.status, 'DEGRADED')
  assert.equal(result.judged.rulings[0].ruling, 'fix')
})

test('a review-only pass never calls the judge, even with findings', async () => {
  const { result, calls } = await run(REVIEW_ONLY_ARGS, [
    ['codex:review_root-cause_1', ok(review('ISSUES', ['b1']))],
    ['codex:review_red-team_1', ok(review('OK'))],
    ['codex:review_coverage_1', ok(review('OK'))],
    ['codex:review_implementability_1', ok(review('OK'))],
    ['review:x:claude-critical#1', review('OK')],
  ])
  assert.equal(result.status, 'ISSUES')
  assert.ok(!calls.some((c) => c.label.startsWith('judge:') || c.model === 'fable'))
})

test('rebuttals and the ledger passed in by the caller reach the lenses and come back as settled', async () => {
  const { result, calls } = await run(
    { ...LOOP_ARGS, maxReviewAttempts: 3, settled: ['ruled reject: an older concern — out of scope'] },
    loop((lens, round) => (lens === 'red-team' && round === '1' ? review('ISSUES', ['wrong claim']) : review('OK')), [
      ['codex:revise_1', ok({ wrote: true, docPath: SPEC, rfcNumber: null, summary: 'w', blockedReason: null, residualOpenQuestions: [], rebutted: ['the reviewer misread the lock (src/lock.ts:12)'] })],
    ]),
  )
  assert.equal(result.status, 'DONE')
  assert.match(promptOf(calls, 'codex:review_red-team_1'), /ruled reject: an older concern/, 'the ledger reaches the first read too')
  assert.match(promptOf(calls, 'codex:review_red-team_2'), /rebutted: the reviewer misread the lock/)
  assert.deepEqual(result.settled, ['ruled reject: an older concern — out of scope', 'rebutted: the reviewer misread the lock (src/lock.ts:12)'])
})

test('reviseExisting reopens the spec to draft and runs the loop without writing one', async () => {
  const docPath = '.feature-state/specs/feature-old.md'
  const { result, calls } = await run(
    { reviseExisting: true, docPath, outputType: 'spec' },
    loop((lens, round) => (lens === 'red-team' && round === '1' ? review('ISSUES', ['b']) : review('OK'))),
  )
  assert.equal(result.status, 'DONE')
  assert.equal(result.docPath, docPath)
  assert.equal(labels(calls)[0], 'reopen:feature-old', 'the slug defaults to the doc name, and reopening comes first')
  assert.ok(!labels(calls).some((l) => l.startsWith('codex:write') || l.startsWith('write:')), 'nothing is written from a brief')
  assert.doesNotMatch(promptOf(calls, 'codex:review_red-team_1'), /design brief is at/, 'there is no brief to point at')
  assert.match(promptOf(calls, 'codex:revise_1'), /Set \(or keep\) status: draft/)

  const missing = await run({ reviseExisting: true, outputType: 'spec' }, loop(() => review('OK')))
  assert.equal(missing.result.status, 'FAILED')
  assert.equal(missing.calls.length, 0)

  const stuck = await run({ reviseExisting: true, docPath, outputType: 'spec' }, loop(() => review('OK'), [['reopen:', { ok: false, note: 'no frontmatter' }]]))
  assert.equal(stuck.result.status, 'FAILED')
  assert.ok(!labels(stuck.calls).some((l) => l.startsWith('codex:review_')))
})
