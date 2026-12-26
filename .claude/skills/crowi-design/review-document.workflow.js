export const meta = {
  name: 'crowi-design-review-document',
  description:
    'Phase B of crowi-design: write the final RFC or an implementation-ready spec from the approved design brief + locked human decisions, then adversarially review it with independent code-grounded lenses and revise until it passes (bounded). RFC/spec writing, all codex review lenses, and revision run through .claude/scripts/codex-run.sh and fail open to Claude. Specs are finalized as implementation_ready only after review + deterministic validation pass. With critical=true a Claude red-team lens is added. After a revision the lenses re-review only what changed; when the loop stalls, one judge rules on what is left and only product decisions reach a person. With reviewOnly=true it skips writing and just reviews an existing doc; with reviseExisting=true it runs the review/revise loop on an existing doc.',
  phases: [
    { title: 'Write', detail: 'sol writer turns the brief + locked decisions into the RFC or code-grounded spec v2' },
    { title: 'Review', detail: 'parallel adversarial codex lenses (+1 Claude lens when critical), code-grounded' },
    { title: 'Revise', detail: 'writer fixes blocking issues in place (rebutting factually-wrong ones); loop bounded by maxReviewAttempts' },
    { title: 'Judge', detail: 'only when the loop stalls: one fable ruling per remaining finding (fix / test / risk / reject / human)' },
    { title: 'Finalize', detail: 'approved spec only: deterministic validator green, then mark implementation_ready' },
  ],
}

// ----------------------------------------------------------------------------
// args — the crowi-design SKILL fills these AFTER the human gate:
//   { slug, title,
//     outputType: 'rfc' | 'spec',
//     briefPath: '.feature-state/design/<slug>.brief.md',
//     scope: 'trivial'|'small'|'medium'|'large',   // for the spec case (crowi-feature)
//     decisions: { approach, answers: {...} },      // locked at the gate
//     maxReviewAttempts: 2,
//     critical?: boolean,        // correctness-critical (data loss / auth / race /
//                                // migration / crypto) -> add one Claude lens
//     escalate?: boolean,        // the main session sets this only after sol/opus rounds failed
//                                // to resolve the document (see SKILL.md); never on a first pass
//     reviewOnly?: true, docPath?: '<existing doc>' } // review an existing RFC/spec only
//     reviseExisting?: true      // with docPath: run the review -> revise loop (and the judge)
//                                // on an existing doc instead of writing one from a brief
//     judgeOnStall?: boolean     // default true: when the loop stalls, one judge rules on what
//                                // is left instead of handing every finding back to a person
//     settled?: string[]         // the previous run's `settled`, so a re-run does not judge again
// ----------------------------------------------------------------------------
// NOTE: in this runtime the workflow `args` input arrives as a JSON STRING
// (verified by probe: typeof args === 'string'), NOT a parsed object. Reading
// args.* directly yields undefined; a dogfooding run did exactly that and the
// writer wandered and overwrote an unrelated spec. Always go through parseArgs.
function parseArgs(a) {
  if (a && typeof a === 'object') return a
  if (typeof a === 'string' && a.trim()) {
    try {
      return JSON.parse(a)
    } catch {
      return {}
    }
  }
  return {}
}
const A = parseArgs(args)
const SLUG = A.slug || (typeof A.docPath === 'string' ? A.docPath.split('/').pop().replace(/\.md$/, '') : undefined)
const TITLE = A.title || SLUG
const OUTPUT = A.outputType === 'rfc' ? 'rfc' : 'spec'
const BRIEF = A.briefPath || `.feature-state/design/${SLUG}.brief.md`
// Only the write path is guaranteed a brief; an existing doc may have none.
const HAS_BRIEF = Boolean(A.briefPath) || (A.reviewOnly !== true && A.reviseExisting !== true)
const SCOPE = A.scope || 'medium'
const DECISIONS = JSON.stringify(A.decisions || {}, null, 2)
const MAX = A.maxReviewAttempts ?? 2
const REVIEW_ONLY = A.reviewOnly === true
const REVISE_EXISTING = !REVIEW_ONLY && A.reviseExisting === true
const JUDGE_ON_STALL = A.judgeOnStall !== false
const CRITICAL = A.critical === true
const ESCALATE = A.escalate === true
// 縮退した round (codex 判定をほぼ経ていない) を明示的に受け入れる escape hatch。
// 既定 false: 縮退 round は OK/ISSUES ではなく DEGRADED を返す。
const ACCEPT_FALLBACK = A.acceptFallback === true
const isRfc = OUTPUT === 'rfc'
const SPEC_CONTRACT = '.claude/skills/_shared/spec-contract.md'
const SPEC_VALIDATOR = '.claude/skills/_shared/validate-implementation-spec.sh'
// Codex writers and reviewers do not read CLAUDE.md, so its severity calibration has to travel in the
// prompts; without it, a multi-replica finding gets answered with a runtime fleet mechanism every time.
const DEPLOYMENT_SCALE =
  `DEPLOYMENT SCALE — crowi is a small internal tool: a few to a few hundred users, one or a few api ` +
  `replicas. A problem that needs a rare race, that a maintenance window or an announcement would avoid, and ` +
  `that an admin can repair is not blocking. Never drop data loss or corruption, a defect an ordinary ` +
  `operation reaches, a wrong result the user cannot tell is wrong, an authorization bypass or a secret ` +
  `exposure. Anything that is only safe when every replica runs the same build or sees the same switch is ` +
  `handled by the maintenance procedure (stop the replicas, run the migration if needed, start them): do not ` +
  `design heartbeats, fleet version or closure proofs, live-replica admission or two-phase flip fences, and do ` +
  `not report their absence. The document states the procedure and the window it leaves for operators.`

// Fail fast BEFORE any agent runs or any file is written. Guards the dogfooding
// failure: string-encoded args -> undefined slug -> the writer overwrote an
// unrelated spec. The write path requires a real slug AND an explicit briefPath.
if (!Number.isInteger(MAX) || MAX < 1) {
  return {
    status: 'FAILED',
    reason: `crowi-design review-document: maxReviewAttempts must be an integer >= 1 (got: ${JSON.stringify(MAX)})`,
  }
} else if (REVIEW_ONLY) {
  if (!A.docPath) return { status: 'FAILED', reason: 'crowi-design review: reviewOnly requires docPath' }
} else if (REVISE_EXISTING) {
  if (typeof A.docPath !== 'string' || !A.docPath || /[\n\r\0]/.test(A.docPath))
    return { status: 'FAILED', reason: 'crowi-design review: reviseExisting requires docPath' }
} else if (!SLUG || !A.briefPath) {
  return {
    status: 'FAILED',
    reason: `crowi-design review-document: write path requires slug + briefPath (got: ${JSON.stringify(A)})`,
  }
}

// ----------------------------------------------------------------------------
// codex offload (spec feature-codex-role-split §4): same thin-glue pattern as
// explore-frame.workflow.js (duplicated — workflow scripts cannot import).
// Schemas passed to codex MUST be OpenAI-strict: additionalProperties:false,
// every property in required (optionals as anyOf [T, null]). The strict schema
// doubles as the Claude fallback's StructuredOutput schema.
// ----------------------------------------------------------------------------
const FALLBACKS = []
const REBUTTED = []
// round を跨いで蓄積する (最終 round のものだけ返すと、中間 round が出した
// preexisting / findings が黙って消える)。返却時に dedup 済み。
const PREEXISTING = []
const ALL_FINDINGS = []
const sanitize = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_')
const RUN_SCOPE = sanitize(SLUG || A.docPath || 'doc')
const envelope = (dataSchema) => ({
  type: 'object',
  required: ['status'],
  additionalProperties: true,
  properties: {
    status: { type: 'string', enum: ['ok', 'codex_unavailable', 'invalid_output'] },
    data: dataSchema,
    note: { type: 'string' },
  },
})

function gluePrompt({ runDir, label, prompt, schema, sandbox, docPathCheck, tier }) {
  return (
    `You are a MECHANICAL RUNNER. Do not analyze the task yourself, do not read the repository, ` +
    `do not improvise.\n` +
    `1) Write these files exactly as given below (Write tool):\n` +
    `   - ${runDir}/prompt.md   <- the content of the PROMPT block (verbatim, without the <<< >>> markers)\n` +
    `   - ${runDir}/schema.json <- the content of the SCHEMA block\n` +
    `2) Run with Bash (set timeout to 600000ms):\n` +
    `   bash .claude/scripts/codex-run.sh --prompt-file ${runDir}/prompt.md --schema-file ${runDir}/schema.json ` +
    `--out ${runDir}/out.json --sandbox ${sandbox} --tier ${tier} --label ${label}\n` +
    `   If the harness moves that command to the background, wait for its completion notification and take the exit ` +
    `code from there. Never wait with a pgrep/ps loop: the pattern also matches the waiting shell itself, so the loop ` +
    `never ends.\n` +
    `3) Return via structured output, branching ONLY on the script's exit code:\n` +
    `   - exit 0 -> Read ${runDir}/out.json and return {status:"ok", data:<its parsed JSON>}.` +
    (docPathCheck
      ? ` BUT first, when data.wrote is true, verify the document with Bash: \`test -s <data.docPath>\`; ` +
        `if that fails, return {status:"invalid_output", note:"docPath missing/empty: <data.docPath>"} instead.`
      : '') +
    `\n` +
    `   - exit 2, or the Bash call errors or is stopped by its timeout (being moved to the background is neither: see 2) -> {status:"codex_unavailable", ` +
    `note:<the last line of ${runDir}/out.json.stderr if readable>}\n` +
    `   - exit 3 -> {status:"invalid_output", note:<same>}\n\n` +
    `PROMPT:\n<<<\n${prompt}\n>>>\n` +
    `SCHEMA:\n<<<\n${JSON.stringify(schema)}\n>>>`
  )
}

async function codexStage({ label, phase: ph, prompt, schema, sandbox, docPathCheck, fallback, tier = 'terra' }) {
  const run = (name) =>
    agent(
      gluePrompt({
        runDir: `.reviews/codex-runs/${RUN_SCOPE}/${sanitize(name)}`,
        label: sanitize(name),
        prompt,
        schema,
        sandbox,
        docPathCheck,
        tier,
      }),
      { model: 'haiku', effort: 'low', schema: envelope(schema), label: `codex:${name}`, phase: ph },
    )
  let glue = await run(label)
  const wroteNothing = (g) => Boolean(g && g.status === 'ok' && g.data && g.data.wrote === false)
  // A writer sometimes answers wrote=false within seconds, without having opened a file. A real refusal
  // (missing brief, target conflict) answers the same way again, also from the Claude fallback, so one more
  // run and then the fallback are safe for both.
  let refusal = null
  if (wroteNothing(glue)) {
    log(`[codex:${label}] wrote nothing (${glue.data.blockedReason || 'no reason given'}) — running it once more`)
    glue = await run(`${label}_retry`)
    if (wroteNothing(glue)) refusal = glue.data
    if (refusal) glue = { status: 'invalid_output', note: `wrote nothing twice: ${refusal.blockedReason || 'no reason given'}` }
  }
  if (glue && glue.status === 'ok' && glue.data) return glue.data
  const why = glue ? `${glue.status}${glue.note ? ` (${glue.note})` : ''}` : 'glue agent failed'
  log(`[codex:${label}] ${why} — falling back to Claude`)
  FALLBACKS.push({ stage: label, reason: why })
  // Without a fallback answer the caller still learns why nothing was written.
  const fb = (await fallback()) ?? refusal
  // fallback 経由で得た結果に印を付ける — round の縮退判定 (何本の lens が独立した
  // codex 判定を経たか) はこの印を数える。schema 検証は済んでいるので追加してよい。
  return fb && typeof fb === 'object' ? { ...fb, viaFallback: true } : fb
}

const REVIEW = {
  type: 'object',
  required: ['verdict', 'blocking', 'preexisting', 'notes'],
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['OK', 'ISSUES'] },
    blocking: {
      type: 'array',
      items: { type: 'string' },
      description: 'concrete, code-grounded blocking issues (each with file:line / section ref). Empty when OK.',
    },
    // Pre-existing repository problems the review surfaced but that the doc
    // neither introduced nor worsened. Reported separately so they are not
    // lost, but they never block this doc — they are seeds for other work.
    preexisting: {
      type: 'array',
      items: { type: 'string' },
      description: 'real problems in existing code that predate this design and are not made worse by it. Never blocking here.',
    },
    notes: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
}
const WRITE_RESULT = {
  type: 'object',
  required: ['wrote', 'docPath', 'rfcNumber', 'summary', 'blockedReason', 'residualOpenQuestions', 'rebutted'],
  additionalProperties: false,
  properties: {
    wrote: {
      type: 'boolean',
      description:
        'true ONLY if you actually wrote the document to the exact target path. false if the brief was missing/empty, or the target path holds an unrelated file (explain in blockedReason). Never write elsewhere.',
    },
    docPath: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    rfcNumber: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    summary: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    blockedReason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    residualOpenQuestions: { type: 'array', items: { type: 'string' } },
    rebutted: {
      type: 'array',
      items: { type: 'string' },
      description:
        'blocking findings you REFUTED with file:line evidence instead of applying (empty when none). Only for the revision pass.',
    },
  },
}
const FINALIZE_RESULT = {
  type: 'object',
  required: ['ready', 'docPath', 'summary', 'blockedReason'],
  additionalProperties: false,
  properties: {
    ready: { type: 'boolean' },
    docPath: { type: 'string' },
    summary: { type: 'string' },
    blockedReason: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
}

const writeInstructions = isRfc
  ? `Write an RFC in English to docs/rfcs/00NN-${SLUG}.md. First read the two most recent ` +
    `docs/rfcs/00*.md to match house style (status header, summary, motivation, design, security, ` +
    `alternatives considered, phased plan) and to pick the next free NN. ` +
    // RFCs are read on the wiki, which renders mermaid. The diagram rules live in the
    // spec contract; the RFC path has to be pointed at them explicitly because it does
    // not otherwise read that file.
    `Then read the "図 (mermaid)" section of ${SPEC_CONTRACT} and apply it: a diagram is optional, ` +
    `but where the design has ordering across actors or cardinality across entities, carry that shape ` +
    `in a mermaid block and use the prose right below it for what the diagram cannot say (why the order ` +
    `is load-bearing, what breaks otherwise). Never restate the diagram in that prose, and do not name ` +
    `identifiers the design deletes unless their removal is the point of the diagram. Do NOT commit.`
  : `Write a spec in Japanese to .feature-state/specs/feature-${SLUG}.md. Read ${SPEC_CONTRACT} and ` +
    `follow implementation-ready spec contract v2 EXACTLY. Set frontmatter spec_contract: 2, ` +
    `status: draft, implementation_ready: false, scope: ${SCOPE}, and grounded_at to the current ` +
    `git rev-parse HEAD used for code grounding. After applying the locked decision, RE-OPEN every ` +
    `referenced implementation file and neighboring test/contract code: this is targeted ` +
    `implementation planning, not a prose-only rendering of the brief. Name every changed/new repo-relative ` +
    `path and symbol, exact reuse target, control/data flow, and contracts for public API/types, auth, validation, ` +
    `errors, transaction/concurrency, backward compatibility/migration, and performance/resource limits, ` +
    `stable AC IDs, AC-to-test-file/case/level mappings, and implementation order. Resolve every ` +
    `implementation choice; use an explicit default only when the human left a non-blocking question open. ` +
    `Do not write production function bodies; exact signatures and pseudocode for non-obvious algorithms are ` +
    `allowed. If the work is multi-phase, use the contract's Phase markers so crowi-feature can gate it.`

// Adversarial lenses — different per output type. Specs reuse crowi-spec-review's
// three correctness lenses plus implementation-readiness; RFCs use a
// design-critique panel.
const lenses = isRfc
  ? [
      {
        key: 'approach',
        task:
          `Critique the CHOSEN approach and the alternatives. Are the alternatives sufficient and fairly ` +
          `evaluated? Is the recommended approach actually right given the real codebase constraints ` +
          `(verify them with file:line)? Where is a trade-off understated or a better option missed?`,
      },
      {
        key: 'completeness',
        task:
          `Hunt for what the RFC MISSES: failure modes, security / abuse vectors (remember the web has ` +
          `NO rehype-sanitize), migration / back-compat, multi-instance / concurrency, performance. ` +
          `Make each gap concrete and code-grounded (file:line).`,
      },
      {
        key: 'quality',
        task:
          `Judge OSS-asset quality: internal consistency (no section contradicts another), scope / ` +
          `phasing sanity, clarity for an external contributor, over-scope (does it re-implement ` +
          `something that already exists? find it with file:line), and any brainstorming-context leaks ` +
          `("素案" / "the user" / "with the user" / placeholder "(you)" author) that make it read as a ` +
          `transcript of the design chat rather than a standalone document. ` +
          // Two ways a diagram becomes a liability rather than an aid; both are quality
          // problems this lens already owns (duplicate sources of truth, and prose that
          // stops being true once the change lands).
          `For any mermaid block: does the prose below it merely restate the picture (two places to keep ` +
          `in sync instead of one), and does it name an identifier this design deletes without saying so?`,
      },
    ]
  : [
      {
        key: 'root-cause',
        task:
          `Re-verify the spec's premises and design judgments against real code, skeptically. Judge each ` +
          `key claim 成立 / 過大 / 誤り with file:line. If it diagnoses a bug or behavior, confirm the ` +
          `actual event sequence in the code (and dependency code if needed).`,
      },
      {
        key: 'red-team',
        task:
          `Red-team the planned approach: find paths where it fails to meet the acceptance criteria or ` +
          `leaves a bug / data-loss / inconsistency — multi-instance, concurrency, stale, race, auth ` +
          `boundary, transaction boundary — as concrete event sequences with file:line. State what the ` +
          `spec is missing.`,
      },
      {
        key: 'coverage',
        task:
          `Coverage + architecture: list failure modes / requirements the spec omits (file:line). Is the ` +
          `chosen design right, or is a different architecture materially safer (trade-off with ` +
          `implementation evidence)? Flag over-scope (re-implementing existing code) and wrong ` +
          `scope / priority.`,
      },
      {
        key: 'implementability',
        task:
          `Implementation readiness against ${SPEC_CONTRACT}: verify every implementation-map path and symbol ` +
          `against the real code (new symbols must have an unambiguous neighboring pattern), every change says ` +
          `exactly what to reuse/change without leaving an architectural choice to the implementer, contracts ` +
          `cover API/types, auth, validation, error, transaction/concurrency, backward compatibility/migration, ` +
          `and performance/resource limits or explicit n/a reasons, and every stable AC maps to a ` +
          `concrete test file + case + level. The draft is expected to have status=draft and ` +
          `implementation_ready=false until this review passes; do not flag those two draft markers.`,
      },
    ]

// The extra Claude lens for correctness-critical topics (decision #2:
// critical-only — normally zero Claude lenses, so a codex blind spot is not a
// single point of failure where it matters most). Red-team flavored:
// lenses[1] is completeness (rfc) / red-team (spec).
const claudeCriticalLens = lenses[1]

function lensPrompt(l, doc, ctx = null) {
  return (
    `crowi-design REVIEWER [${l.key}] of the ${isRfc ? 'RFC' : 'spec'} at ${doc}` +
    (HAS_BRIEF ? ` (the design brief is at ${BRIEF} for context)` : '') +
    `. ${l.task}\n` +
    `SCOPE CONTRACT — the human locked these decisions at the design gate; they are settled, not ` +
    `up for re-litigation:\n${DECISIONS}\n` +
    `The document's out-of-scope section ("やらないこと" / non-goals) is part of that contract. Do NOT ` +
    `report the ABSENCE of out-of-scope work as blocking — "this doc does not solve X" is not a finding ` +
    `when X is declared out of scope. What IS blocking: an in-scope change that makes something worse ` +
    `(name the in-scope change and the damage, file:line); an in-scope claim that is factually wrong; ` +
    `an out-of-scope declaration that is self-contradictory (the doc relies on the very thing it excludes).\n` +
    `Pre-existing problems in the repository that this design neither introduced nor worsened go in ` +
    `preexisting[] (still code-grounded, file:line) — they are valuable, but they do not block THIS doc.\n` +
    `${DEPLOYMENT_SCALE}\n` +
    `Be adversarial and code-grounded: do NOT rubber-stamp, anchor every claim with file:line, ` +
    `read dependency code if needed. Analysis only — do NOT edit the document. Return ` +
    `verdict=ISSUES with a concrete blocking[] list when material problems remain, else ` +
    `verdict=OK with blocking=[].` +
    (SETTLED.length
      ? `\nSETTLED — rebutted with evidence or ruled on by the judge. Do not raise these again unless you can ` +
        `show against the code (file:line) that the rebuttal or ruling is itself wrong:\n- ${SETTLED.join('\n- ')}`
      : '') +
    reReviewBlock(doc, ctx)
  )
}

// ---- convergence: after a revision a lens re-reviews what changed ----
// A fresh read of the whole document turns up new long-tail concerns every
// round, so a loop of full reads never runs dry: the bound is reached and every
// finding goes back to a person. After a revision a lens therefore gets the diff
// against the pre-revision copy, its own earlier findings and what is already
// settled, and may block only on what the revision left unresolved or broke, or
// on a critical problem. Anything else it notices is kept in deferred[] for the
// report and does not block.
// Seeded from args.settled: a re-run after a person decided something passes the
// previous run's `settled` back, so what was already ruled is not judged again.
const SETTLED = Array.isArray(A.settled) ? A.settled.filter((x) => typeof x === 'string') : []
const APPLIED = [] // the judge's fix / test / risk rulings the judged revision had to apply
const DEFERRED = [] // untagged findings of re-reviews: reported, never looped on
const PREVIOUS = new Map() // lens name -> its blocking[] on the text before the latest revision
const RE_REVIEW_TAGS = {
  delta: ['unresolved', 'introduced', 'new-critical'],
  postJudge: ['unapplied', 'introduced', 'new-critical'],
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const snapPath = (attempt) => `.reviews/codex-runs/${RUN_SCOPE}/revise_${attempt}/before.md`
// A tag may follow a list marker or bold, in any case: "- **[Unresolved]** ...".
const tagOf = (b) => (String(b).match(/^\s*(?:[-*•]\s*|\d+[.)]\s*)?(?:\*\*|__)?\s*\[([a-z-]+)\]/i) || [])[1]?.toLowerCase()
function reReviewBlock(doc, ctx) {
  if (!ctx) return ''
  return (
    `\nRE-REVIEW — this is not a fresh review: the document was revised after you last read it. See exactly what ` +
    `changed with: diff -u ${shq(ctx.diffFrom)} ${shq(doc)} (run it as written).\n` +
    (ctx.previous.length ? `Your findings on the earlier text:\n- ${ctx.previous.join('\n- ')}\n` : '') +
    (ctx.mode === 'postJudge' && APPLIED.length
      ? `The revision had to apply these rulings of the judge:\n- ${APPLIED.join('\n- ')}\n`
      : '') +
    `Report as blocking ONLY items that start with one of these tags:\n` +
    (ctx.mode === 'delta' ? `- "[unresolved] " — one of your earlier findings that the revision did not resolve;\n` : '') +
    (ctx.mode === 'postJudge' ? `- "[unapplied] " — one of the rulings above that the document does not reflect;\n` : '') +
    `- "[introduced] " — a problem that a changed passage introduced (quote the changed line);\n` +
    `- "[new-critical] " — a new problem in unchanged text, ONLY when it means data loss, an authorization or ` +
    `security bypass, corrupted data, or that the document cannot be implemented as written, with a concrete ` +
    `failure scenario (file:line).\n` +
    `Anything else you notice, put in blocking WITHOUT a tag: it is kept as a deferred note for the people who ` +
    `read the result, and it does not block.`
  )
}
// Untagged findings of a re-review are deferred, not blocking.
function gateReReview(r, ctx) {
  if (!r || !ctx || r.verdict !== 'ISSUES') return r
  const allowed = RE_REVIEW_TAGS[ctx.mode]
  const keep = []
  for (const b of r.blocking || []) {
    if (allowed.includes(tagOf(b))) keep.push(b)
    else DEFERRED.push(`[${r.lens}] ${b}`)
  }
  return { ...r, blocking: keep, verdict: keep.length ? 'ISSUES' : 'OK' }
}

// ---- structured findings + degraded-round accounting ----------------------
// mustFix: 指摘がこの doc の修正必須になる lens。carryForward: 「何が足りないか」を
// 挙げる系の lens (coverage / completeness) — その指摘は doc を落とすのではなく
// 実装・次の設計へ持ち越す粒度。preexisting は verdict に関係なく全 lens から拾う。
// dedup キーは lens+category+text (同一指摘が複数 round で再出しても 1 件)。
const MUST_FIX_LENSES = new Set(isRfc ? ['approach', 'quality'] : ['root-cause', 'red-team', 'implementability'])
function findingsOf(reviews) {
  const out = []
  const seen = new Set()
  const add = (lens, category, text) => {
    const key = `${lens}\u0000${category}\u0000${text}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ lens, category, text })
  }
  for (const r of reviews) {
    const lens = r.lens || 'unknown'
    // claude-<key> is the same review as <key> run by a different model (see
    // claudeCriticalLens above) — classify it by the underlying lens, not by
    // the claude- prefix, or a lens like claude-completeness (rfc) would be
    // forced mustFix while its codex-run sibling completeness stays carryForward.
    const mustFix = MUST_FIX_LENSES.has(lens.replace(/^claude-/, ''))
    if (r.verdict === 'ISSUES') for (const b of r.blocking || []) add(lens, mustFix ? 'mustFix' : 'carryForward', b)
    for (const pre of r.preexisting || []) add(lens, 'preexisting', pre)
  }
  return out
}
const dedupe = (arr) => [...new Set(arr)]
function collectRound(reviews) {
  for (const f of findingsOf(reviews)) {
    if (!ALL_FINDINGS.some((g) => g.lens === f.lens && g.category === f.category && g.text === f.text)) ALL_FINDINGS.push(f)
  }
  for (const r of reviews) for (const pre of r.preexisting || []) if (!PREEXISTING.includes(pre)) PREEXISTING.push(pre)
}
// round の縮退度 = 独立した codex 判定を経なかった lens の数
// (死んで消えた lens + Claude fallback で走った lens)。fail-open のままだと
// codex が全滅した round でも blocking が空なら OK が返る — 縮退が閾値以上の
// round の verdict は信用せず DEGRADED を返す (ACCEPT_FALLBACK で明示上書き可)。
const DEGRADED_THRESHOLD = CRITICAL ? 3 : 2
function roundStats(reviews, attempt) {
  const planned = lenses.length + (CRITICAL ? 1 : 0)
  const viaFallback = reviews.filter((r) => r.viaFallback === true).length
  const dead = Math.max(0, planned - reviews.length)
  return {
    attempt,
    lensesPlanned: planned,
    lensesReturned: reviews.length,
    viaFallback,
    deadLenses: dead,
    nonIndependent: viaFallback + dead,
  }
}
const isDegradedRound = (stats) => stats.nonIndependent >= DEGRADED_THRESHOLD

// `reReview` = { mode: 'delta' | 'postJudge', diffFrom: <pre-revision snapshot> }
// makes every lens re-review the change instead of reading the text afresh.
// `decisive` marks the verify round after the judge, which also decides the
// verdict. `attempt` is a round number, or 'judged' for that verify round.
async function runReview(doc, attempt, { reReview = null, decisive = false } = {}) {
  phase('Review')
  const deciding = REVIEW_ONLY || attempt === MAX || decisive
  // Escalation (crowi-design decision 2026-07-13): reviewers run on the
  // general tier (terra) for early rounds, but the DECISIVE round (the one that
  // flips APPROVED vs NEEDS_WORK) runs on the hardest default tier (sol). So a
  // doc that terra keeps bouncing gets one stronger judgment before we give up,
  // without paying sol on every round.
  const reviewTier = attempt === MAX || decisive ? 'sol' : 'terra'
  // The frontier tiers (codex astra, claude fable) are the most expensive, so
  // no lens ever reaches them by default: sol and opus are the ceiling. Only
  // when the main session passes `escalate` (sol/opus rounds already failed to
  // settle the document) does the critical lens (lenses[1] — red-team for a
  // spec, completeness for an RFC) of the deciding round get one frontier read.
  // The stall judge (judgeStall below) is the one automatic exception, and it
  // reviews nothing: it rules once on findings the lenses already made.
  const frontier = ESCALATE && deciding
  // `args.reviewTier` forces a tier for EVERY lens of EVERY round, overriding
  // both the escalation and the frontier read above. Use it when the caller
  // already knows the doc needs a specific tier — e.g. a /crowi-spec-review
  // re-run after a structural rewrite, where round 1 IS the decisive round and
  // waiting for attempt === MAX would just burn terra rounds on a doc that has
  // already been through one pass.
  const tierFor = (l) => A.reviewTier || (frontier && l.key === claudeCriticalLens.key ? 'astra' : reviewTier)
  const ctxFor = (name) =>
    reReview
      ? { mode: reReview.mode, diffFrom: reReview.diffFrom, previous: reReview.mode === 'delta' ? PREVIOUS.get(name) || [] : [] }
      : null
  const ctxs = []
  const jobs = lenses.map((l) => {
    const ctx = ctxFor(l.key)
    ctxs.push(ctx)
    return () =>
      codexStage({
        label: `review_${l.key}_${attempt}`,
        phase: 'Review',
        sandbox: 'read-only',
        tier: tierFor(l),
        schema: REVIEW,
        prompt: lensPrompt(l, doc, ctx) + `\nReturn your final answer as JSON matching the output schema.`,
        fallback: () =>
          agent(lensPrompt(l, doc, ctx), {
            agentType: 'general-purpose',
            effort: 'high',
            label: `review:${SLUG}:${l.key}#${attempt}`,
            phase: 'Review',
            schema: REVIEW,
          }),
      }).then((r) => (r ? { ...r, lens: l.key } : null))
  })
  if (CRITICAL) {
    const name = `claude-${claudeCriticalLens.key}`
    const ctx = ctxFor(name)
    ctxs.push(ctx)
    jobs.push(() =>
      agent(lensPrompt({ key: name, task: claudeCriticalLens.task }, doc, ctx), {
        agentType: 'general-purpose',
        effort: 'high',
        ...(frontier ? { model: 'fable' } : {}),
        label: `review:${SLUG}:claude-critical#${attempt}`,
        phase: 'Review',
        schema: REVIEW,
      }).then((r) => (r ? { ...r, lens: name } : null)),
    )
  }
  // Gate each result against its own lens's context before dropping dead
  // lenses, so the two lists stay aligned and deferred notes never reach findings.
  return (await parallel(jobs)).map((r, i) => gateReReview(r, ctxs[i])).filter(Boolean)
}

// ---- review-only path: skip writing, run one adversarial round, report ----
if (REVIEW_ONLY) {
  const doc = A.docPath
  const reviews = await runReview(doc, 1)
  if (reviews.length === 0)
    return { status: 'FAILED', reason: 'all reviewers failed', docPath: doc, slug: SLUG, codexFallbacks: FALLBACKS }
  collectRound(reviews)
  const stats = roundStats(reviews, 1)
  const blocking = reviews.flatMap((r) => (r.verdict === 'ISSUES' ? r.blocking : []))
  const common = {
    docPath: doc,
    outputType: OUTPUT,
    blocking,
    preexisting: dedupe(PREEXISTING),
    findings: ALL_FINDINGS,
    reviewStats: stats,
    reviewSummary: reviews.map((r) => ({ lens: r.lens, verdict: r.verdict, blocking: r.blocking, preexisting: r.preexisting || [] })),
    codexFallbacks: FALLBACKS,
  }
  // 縮退 round の verdict は信用しない: OK でも ISSUES でも DEGRADED を返し、
  // 呼び出し側 (crowi-spec-review) が「このまま採用するか、codex 復旧後に
  // 再実行するか、acceptFallback: true で明示的に受け入れるか」を決める。
  if (isDegradedRound(stats) && !ACCEPT_FALLBACK) {
    return { status: 'DEGRADED', reason: 'codex_degraded_this_round', ...common }
  }
  return { status: blocking.length === 0 ? 'OK' : 'ISSUES', ...common }
}

// ---- write -> review -> revise loop ----
if (!REVISE_EXISTING) phase('Write')
const TARGET = isRfc ? `docs/rfcs/00NN-${SLUG}.md (you choose NN = the next free number)` : `.feature-state/specs/feature-${SLUG}.md`
const writerBody =
  `crowi-design WRITER for "${TITLE}" (${SLUG}).\n` +
  `SAFETY: write ONLY to ${TARGET} — never any other file. First confirm the brief exists and is ` +
  `non-empty at ${BRIEF}; if it is missing or empty, do NOT write anything and return wrote=false with a ` +
  `blockedReason. If a file already exists at the target and it describes an UNRELATED feature (not this ` +
  `design), STOP and return wrote=false (conflict) instead of overwriting it.\n` +
  `Those two are the ONLY cases in which you may return wrote=false, and each requires a blockedReason. ` +
  `Writing is otherwise mandatory: an under-specified corner, a decision you cannot settle, or a ` +
  `contradiction you cannot resolve is recorded in residualOpenQuestions — it is never a reason to ` +
  `return without a document. Returning an investigation summary in place of the document is a failure.\n` +
  `The brief is authoritative for MECHANISM (how a thing works, which existing component already does it). ` +
  `The locked decisions are authoritative for JUDGEMENT (which option was chosen, what is out of scope). ` +
  `When the decisions constrain what may not be done, they narrow the brief's mechanism — they do not ` +
  `replace it, and they never license removing something the design is made of. If a decision seems to ` +
  `forbid the feature's own substance, you have misread it: re-read the brief and record the tension in ` +
  `residualOpenQuestions rather than designing the substance away.\n` +
  `Read the approved design brief at ${BRIEF}. Apply the locked human decisions:\n${DECISIONS}\n\n` +
  `${DEPLOYMENT_SCALE}\n\n` +
  `${writeInstructions}\n` +
  `AUDIENCE — write the document to stand on its own when read cold from the repo by ` +
  (isRfc ? `an external OSS contributor ` : `the implementer (and crowi-feature) `) +
  `who was NOT in the design conversation; it must NOT read as a transcript of the brainstorming. ` +
  `Forbidden chat-context artifacts: "素案" / "draft proposal" framing; "the user" / "with the user" / ` +
  `"the user's framing" / "we agreed" / "while we're here" referring to the design chat; a placeholder ` +
  `author like "(you)" (use the real author from the brief, or omit the field). Name rejected ` +
  `alternatives by their objective public names (e.g. "a Hugo-style URL fragment"), not "the 素案". ` +
  `(Referring to the END-USER — "ユーザー視点", "the user uploads an image" — is fine; the ban is only on ` +
  `referencing the design conversation.) Every reference must resolve from the repo / other RFCs, never ` +
  `from the chat.\n` +
  `Resolve the open questions the human answered; for any still-open question, write it explicitly into ` +
  `the document's open-questions section (do NOT silently drop it). Ground design claims in real code ` +
  `(file:line) where relevant. Once written, return wrote=true with the doc path (+ rfcNumber for an ` +
  `RFC) and any residual open questions (rebutted=[]).`

// The authoritative RFC/spec is a hardest-tier stage. For specs this is the
// targeted, post-human-gate implementation plan; using a cheaper writer here
// would discard the code-level detail that kickoff relies on.
let draft = REVISE_EXISTING
  ? { wrote: true, docPath: A.docPath, rfcNumber: null, residualOpenQuestions: [], rebutted: [] }
  : await codexStage({
      label: 'write',
      phase: 'Write',
      sandbox: 'workspace-write',
      tier: 'sol',
      schema: WRITE_RESULT,
      docPathCheck: true,
      prompt: writerBody + `\nReturn your final answer as JSON matching the output schema.`,
      fallback: () =>
        agent(writerBody, {
          agentType: 'general-purpose',
          effort: 'high',
          label: `write:${SLUG}`,
          phase: 'Write',
          schema: WRITE_RESULT,
        }),
    })
if (draft === null) return { status: 'FAILED', reason: 'writer did not complete', slug: SLUG, codexFallbacks: FALLBACKS }
if (draft.wrote === false)
  return {
    status: 'FAILED',
    reason: draft.blockedReason || 'writer declined to write (missing brief or target conflict)',
    slug: SLUG,
    codexFallbacks: FALLBACKS,
  }
const DOC = draft.docPath
if (!DOC) return { status: 'FAILED', reason: 'writer set wrote=true but returned no docPath', slug: SLUG, codexFallbacks: FALLBACKS }

const RUNNER_RESULT = {
  type: 'object',
  required: ['ok', 'note'],
  additionalProperties: false,
  properties: { ok: { type: 'boolean' }, note: { type: 'string' } },
}
// A spec under revision is no longer approved: put it back to draft first, so a
// run that ends without approval cannot leave it marked ready for kickoff. The
// finalizer sets it back to approved once the review passes.
if (REVISE_EXISTING && !isRfc) {
  const reopened = await agent(
    `You are a MECHANICAL EDITOR. In the YAML frontmatter of ${DOC}, set status: draft and implementation_ready: false. ` +
      `Change nothing else in the file (no other field, no body text). If the fields already have these values, change ` +
      `nothing. Return ok=true when the file now has both values, else ok=false with what happened in note.`,
    { model: 'haiku', effort: 'low', label: `reopen:${SLUG}`, phase: 'Review', schema: RUNNER_RESULT },
  )
  if (!reopened || reopened.ok !== true)
    return {
      status: 'FAILED',
      reason: `could not put the spec back to draft before revising it: ${reopened ? reopened.note : 'the editor returned nothing'}`,
      docPath: DOC,
      slug: SLUG,
      codexFallbacks: FALLBACKS,
    }
}

// The pre-revision copy is what a re-review diffs against, and what a failed
// judged revision is restored from. Returns the snapshot path, or null when the
// copy could not be confirmed (the next round then reads the text afresh).
async function runCommand(label, command) {
  const r = await agent(
    `You are a MECHANICAL RUNNER. Run exactly this one command with Bash, from the repository root, and nothing else:\n` +
      `${command}\nReturn ok=true when it exits 0, else ok=false with the last line of its output in note.`,
    { model: 'haiku', effort: 'low', label, phase: 'Revise', schema: RUNNER_RESULT },
  )
  return Boolean(r && r.ok === true)
}
async function snapshotDoc(attempt) {
  const dest = snapPath(attempt)
  const dir = dest.slice(0, dest.lastIndexOf('/'))
  const ok = await runCommand(`snapshot:${SLUG}#${attempt}`, `mkdir -p ${shq(dir)} && cp ${shq(DOC)} ${shq(dest)} && test -s ${shq(dest)}`)
  return ok ? dest : null
}
const restoreDoc = (attempt) => runCommand(`restore:${SLUG}#${attempt}`, `cp ${shq(snapPath(attempt))} ${shq(DOC)}`)

const summaryOf = (reviews) => reviews.map((r) => ({ lens: r.lens, verdict: r.verdict, blocking: r.blocking, preexisting: r.preexisting || [] }))
const mustFixOf = (reviews) =>
  reviews.flatMap((r) => (r.verdict === 'ISSUES' && MUST_FIX_LENSES.has(r.lens.replace(/^claude-/, '')) ? r.blocking : []))
const mustFixCounts = []
let JUDGED = null
// The fields every NEEDS_WORK carries, whichever way the loop stopped.
function needsWork({ blocking, reviews, notConverging = false, needsHuman = [], reason = null }) {
  return {
    status: 'NEEDS_WORK',
    ...(reason ? { reason } : {}),
    docPath: DOC,
    rfcNumber: draft.rfcNumber,
    outputType: OUTPUT,
    residualOpenQuestions: draft.residualOpenQuestions || [],
    rebutted: REBUTTED,
    blocking,
    needsHuman,
    notConverging,
    mustFixCounts,
    judged: JUDGED,
    deferred: DEFERRED,
    settled: SETTLED,
    preexisting: dedupe(PREEXISTING),
    findings: ALL_FINDINGS,
    reviewSummary: summaryOf(reviews),
    codexFallbacks: FALLBACKS,
  }
}
const degraded = (stats, reviews) => ({
  status: 'DEGRADED',
  reason: 'codex_degraded_this_round',
  docPath: DOC,
  rfcNumber: draft.rfcNumber,
  outputType: OUTPUT,
  reviewStats: stats,
  judged: JUDGED,
  deferred: DEFERRED,
  settled: SETTLED,
  findings: ALL_FINDINGS,
  preexisting: dedupe(PREEXISTING),
  reviewSummary: summaryOf(reviews),
  codexFallbacks: FALLBACKS,
})

// ---- the judge: one ruling per remaining finding when the loop stalls ----
// Handing every remaining finding back to a person turns each long-tail concern
// into a question for them. The judge rules on each finding once; only the
// product decisions it cannot make (human) reach a person. This is the one
// place the workflow reaches the frontier claude model without `escalate`: it
// runs at most once per run, only after the sol/terra rounds stopped converging.
const JUDGE = {
  type: 'object',
  required: ['rulings', 'summary'],
  additionalProperties: false,
  properties: {
    rulings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'ruling', 'reason', 'instruction'],
        additionalProperties: false,
        properties: {
          index: { type: 'integer', description: 'the number of the finding in the list' },
          ruling: { type: 'string', enum: ['fix', 'test', 'risk', 'reject', 'human'] },
          reason: { type: 'string', description: 'why, with file:line or the section of the document' },
          instruction: {
            type: 'string',
            description: 'fix: the exact edit; test: the AC / test-plan row to add; risk: the default and where it goes; otherwise empty',
          },
        },
      },
    },
    summary: { type: 'string' },
  },
}
function judgePrompt(findings) {
  return (
    `crowi-design JUDGE for the ${isRfc ? 'RFC' : 'spec'} at ${DOC}. The adversarial review -> revision loop ` +
    `stopped converging (must-fix findings per round: ${mustFixCounts.join(', ')}). Re-reading a whole document keeps ` +
    `producing new long-tail concerns, so another round would not settle it. End the loop with one ruling per ` +
    `remaining finding, so the document can be finalized now.\n` +
    `LOCKED DECISIONS (settled, not up for re-litigation):\n${DECISIONS}\n` +
    `${DEPLOYMENT_SCALE}\n` +
    (SETTLED.length ? `ALREADY SETTLED:\n- ${SETTLED.join('\n- ')}\n` : '') +
    `REMAINING FINDINGS:\n${findings.map((f, i) => `${i + 1}. [${f.lens}] ${f.text}`).join('\n')}\n` +
    `Read the document and the code it names (file:line) before ruling. Rulings:\n` +
    `- fix: a real defect in what the document says that would make the implementation wrong, with a concrete ` +
    `failure scenario. instruction = the exact edit.\n` +
    `- test: the concern is real and is best settled by a check the implementation must pass. instruction = the ` +
    `acceptance criterion / test-plan row to add.\n` +
    `- risk: real but acceptable for this scope, or a long-tail case. instruction = the one-line default and that ` +
    `it goes to the open questions.\n` +
    `- reject: not a defect — wrong against the code (cite file:line), contradicts a locked decision, the ` +
    `deployment scale or the non-goals, already settled, or not material.\n` +
    `- human: ONLY when settling it needs a product decision (what users see, scope, cost) that the locked ` +
    `decisions do not cover. A technical choice you can make is not human.\n` +
    `Prefer the smallest ruling that makes the implementation correct. Analysis only — do not edit anything.`
  )
}
// Returns { status: 'APPROVED', reviews } or a finished result (NEEDS_WORK / DEGRADED / FAILED).
async function judgeStall(reviews, notConverging) {
  phase('Judge')
  const findings = reviews.filter((r) => r.verdict === 'ISSUES').flatMap((r) => r.blocking.map((text) => ({ lens: r.lens, text })))
  const prompt = judgePrompt(findings)
  const opts = { agentType: 'general-purpose', effort: 'high', phase: 'Judge', schema: JUDGE }
  const valid = (r) => r && Array.isArray(r.rulings)
  let r = await agent(prompt, { ...opts, model: 'fable', label: `judge:${SLUG}` })
  if (!valid(r)) r = await agent(prompt, { ...opts, label: `judge:${SLUG}:retry` })
  const byIndex = new Map()
  if (valid(r))
    for (const x of r.rulings)
      if (Number.isInteger(x.index) && x.index >= 1 && x.index <= findings.length && !byIndex.has(x.index)) byIndex.set(x.index, x)
  // A finding the judge did not rule on is not settled: it goes to a person.
  const rulings = findings.map((f, i) => {
    const x = byIndex.get(i + 1)
    return x
      ? { lens: f.lens, finding: f.text, ruling: x.ruling, reason: x.reason, instruction: x.instruction }
      : { lens: f.lens, finding: f.text, ruling: 'human', reason: 'the judge returned no ruling for this finding', instruction: '' }
  })
  JUDGED = { summary: valid(r) ? r.summary : 'the judge did not answer', rulings }
  SETTLED.push(...rulings.map((x) => `ruled ${x.ruling}: ${x.finding}${x.reason ? ` — ${x.reason}` : ''}`))
  const humanRulings = rulings.filter((x) => x.ruling === 'human')
  const human = humanRulings.map((x) => `[${x.lens}] ${x.finding}${x.reason ? ` — ${x.reason}` : ''}`)
  const humanBlocking = humanRulings.map((x) => x.finding)
  const apply = rulings.filter((x) => x.ruling === 'fix' || x.ruling === 'test' || x.ruling === 'risk')
  // Nothing to change in the text (every ruling is reject or human): the rejected
  // findings are settled as they stand, and the ones for a person stay open.
  if (apply.length === 0) {
    if (human.length === 0) return { status: 'APPROVED', reviews }
    return needsWork({ blocking: humanBlocking, reviews, notConverging, needsHuman: human })
  }
  phase('Revise')
  const snap = await snapshotDoc('judged')
  if (!snap)
    return needsWork({
      blocking: findings.map((f) => f.text),
      reviews,
      notConverging,
      needsHuman: human,
      reason: 'could not snapshot the document before applying the rulings; nothing was applied',
    })
  const body =
    `crowi-design WRITER (judged revision) for the ${isRfc ? 'RFC' : 'spec'} at ${DOC}. A judge ruled on the ` +
    `findings the review loop could not settle. Apply exactly these rulings and nothing else:\n` +
    apply.map((x) => `- ${x.ruling}: ${x.instruction || x.finding}`).join('\n') +
    `\nfix = make the edit; test = add the acceptance criterion / test-plan row (keep the AC ID scheme and the ` +
    `AC-to-test mapping consistent); risk = record it in the open questions section with the default.\n` +
    `Apply each as a targeted in-place edit of the passage it concerns. Never rewrite or regenerate the whole ` +
    `document: everything you are not changing stays as it is.` +
    (isRfc ? ` ` : ` Set (or keep) status: draft and implementation_ready: false; only the finalizer may mark it ready. `) +
    `Return wrote=true, the (unchanged) doc path, any residual open questions, and rebutted=[].`
  const revised = await codexStage({
    label: 'revise_judged',
    phase: 'Revise',
    sandbox: 'workspace-write',
    schema: WRITE_RESULT,
    docPathCheck: true,
    prompt: body + `\nReturn your final answer as JSON matching the output schema.`,
    fallback: () => agent(body, { agentType: 'general-purpose', label: `revise:${SLUG}#judged`, phase: 'Revise', schema: WRITE_RESULT }),
  })
  if (revised === null || revised.wrote !== true) {
    // It may have written part of the document before failing; do not keep it.
    const what = revised === null ? 'the revision returned nothing' : `the reviser did not write (${revised.blockedReason || 'no reason given'})`
    if (!(await restoreDoc('judged')))
      return {
        status: 'FAILED',
        reason: `applying the judge's rulings did not complete (${what}) and the document could not be restored from ${snap}`,
        docPath: DOC,
        slug: SLUG,
        judged: JUDGED,
        codexFallbacks: FALLBACKS,
      }
    return needsWork({
      blocking: findings.map((f) => f.text),
      reviews,
      notConverging,
      needsHuman: human,
      reason: `applying the judge's rulings did not complete (${what}); the document was restored`,
    })
  }
  if (revised.residualOpenQuestions) draft.residualOpenQuestions = revised.residualOpenQuestions
  APPLIED.push(...apply.map((x) => `${x.ruling}: ${x.instruction || x.finding}`))
  // The lenses check only what the rulings changed; an earlier finding is
  // settled by its ruling and cannot be raised again as [unresolved].
  const verify = await runReview(DOC, 'judged', { reReview: { mode: 'postJudge', diffFrom: snap }, decisive: true })
  if (verify.length === 0)
    return { status: 'FAILED', reason: 'all reviewers failed after the judged revision', docPath: DOC, slug: SLUG, judged: JUDGED, codexFallbacks: FALLBACKS }
  collectRound(verify)
  const stats = roundStats(verify, 'judged')
  if (isDegradedRound(stats) && !ACCEPT_FALLBACK) return degraded(stats, verify)
  mustFixCounts.push(mustFixOf(verify).length)
  const after = verify.flatMap((r) => (r.verdict === 'ISSUES' ? r.blocking : []))
  if (after.length === 0 && human.length === 0) return { status: 'APPROVED', reviews: verify }
  return needsWork({
    blocking: [...humanBlocking, ...after],
    reviews: verify,
    notConverging,
    needsHuman: [...human, ...after.map((b) => `after the judge: ${b}`)],
  })
}

let verdict = null
let lastReviews = []
let reReview = null // set after an accepted revision: the next round re-reviews the diff
for (let attempt = 1; attempt <= MAX; attempt++) {
  const reviews = await runReview(DOC, attempt, { reReview })
  if (reviews.length === 0)
    return { status: 'FAILED', reason: 'all reviewers failed', docPath: DOC, slug: SLUG, codexFallbacks: FALLBACKS }
  lastReviews = reviews
  collectRound(reviews)
  const stats = roundStats(reviews, attempt)
  // 縮退 round は APPROVED にも NEEDS_WORK にも進めない — この round の verdict
  // 自体が独立した codex 判定をほぼ経ていないため。呼び出し側が codex 復旧後に
  // 再実行するか、acceptFallback: true で明示的に受け入れる。
  if (isDegradedRound(stats) && !ACCEPT_FALLBACK) return degraded(stats, reviews)
  const blocking = reviews.flatMap((r) => (r.verdict === 'ISSUES' ? r.blocking : []))
  const mustFix = mustFixOf(reviews)
  const baseline = mustFixCounts.length ? mustFixCounts[mustFixCounts.length - 1] : null
  mustFixCounts.push(mustFix.length)
  log(`[${SLUG}] review ${attempt}/${MAX}: ${blocking.length} blocking issue(s) across ${reviews.length} lenses`)
  if (blocking.length === 0) {
    verdict = 'APPROVED'
    break
  }
  // The must-fix count did not go down after a revision: another round of the
  // same kind will not settle it.
  const notConverging = baseline !== null && mustFix.length > 0 && mustFix.length >= baseline
  if (attempt === MAX || notConverging) {
    if (!JUDGE_ON_STALL) return needsWork({ blocking, reviews, notConverging })
    const j = await judgeStall(reviews, notConverging)
    if (j.status !== 'APPROVED') return j
    verdict = 'APPROVED'
    lastReviews = j.reviews
    break
  }
  phase('Revise')
  const snap = await snapshotDoc(attempt)
  // Rebuttal rule (independent hardening): a factually-wrong blocking finding
  // must be refuted with file:line evidence and reported in rebutted[], never
  // appeased with bolted-on caveats. Fresh run each time (no codex resume —
  // §15 OQ-4); the doc itself carries the accumulated state.
  const reviseBody =
    `crowi-design WRITER (revision ${attempt}) for the ${isRfc ? 'RFC' : 'spec'} at ${DOC}. The ` +
    `adversarial review found these blocking issues — fix ALL of them in place (edit the document), ` +
    `correcting the design where the reviewers proved it wrong (do NOT just bolt on caveats):\n` +
    `- ${blocking.join('\n- ')}\n` +
    `EXCEPTION — rebuttal: if a blocking finding is itself factually wrong, refute it against real ` +
    `code (file:line), do NOT apply it, and return it in rebutted[] with the evidence. Appeasing a ` +
    `wrong finding by adding caveats to the document is forbidden.\n` +
    `A finding that asks for a runtime fleet mechanism is answered under this rule, not by building one:\n` +
    `${DEPLOYMENT_SCALE}\n` +
    `Keep the document's format / schema intact. Edit the passages the findings concern in place; do not ` +
    `regenerate the whole document, so the next review can read the change as a diff.` +
    (isRfc ? ` ` : ` Set (or keep) status: draft and implementation_ready: false; only the finalizer may mark it ready. `) +
    `Return wrote=true, the (unchanged) doc path, any ` +
    `residual open questions, and rebutted[].`
  const revised = await codexStage({
    label: `revise_${attempt}`,
    phase: 'Revise',
    sandbox: 'workspace-write',
    schema: WRITE_RESULT,
    docPathCheck: true,
    prompt: reviseBody + `\nReturn your final answer as JSON matching the output schema.`,
    fallback: () =>
      agent(reviseBody, {
        agentType: 'general-purpose',
        label: `revise:${SLUG}#${attempt}`,
        phase: 'Revise',
        schema: WRITE_RESULT,
      }),
  })
  if (revised === null) return { status: 'FAILED', reason: 'revision did not complete', docPath: DOC, slug: SLUG, codexFallbacks: FALLBACKS }
  if (revised.residualOpenQuestions) draft.residualOpenQuestions = revised.residualOpenQuestions
  const rebuttedNow = Array.isArray(revised.rebutted) ? revised.rebutted : []
  if (rebuttedNow.length) REBUTTED.push(...rebuttedNow)
  // Only rebuttals settle here. A finding the reviser says it fixed is checked by
  // the next re-review ([unresolved]); settling it now would hide a failed fix.
  SETTLED.push(...rebuttedNow.map((b) => `rebutted: ${b}`))
  PREVIOUS.clear()
  for (const r of reviews) if (r.verdict === 'ISSUES') PREVIOUS.set(r.lens, r.blocking)
  reReview = snap ? { mode: 'delta', diffFrom: snap } : null
}

if (verdict !== 'APPROVED') {
  return {
    status: 'FAILED',
    reason: 'crowi-design review-document: review loop ended without an APPROVED verdict',
    docPath: DOC,
    slug: SLUG,
    codexFallbacks: FALLBACKS,
  }
}

if (!isRfc) {
  phase('Finalize')
  const finalize = await agent(
    `You are a MECHANICAL FINALIZER for the approved spec at ${DOC}. Do not redesign or rewrite prose. ` +
      `Change exactly these frontmatter fields: status: draft -> status: approved and ` +
      `implementation_ready: false -> implementation_ready: true. Then run from the repository root: ` +
      `bash "${SPEC_VALIDATOR}" "${DOC}". If it exits 0, return ready=true. If it fails, restore both fields ` +
      `to draft/false and return ready=false with the validator output in blockedReason. Do not edit any ` +
      `other file or field.`,
    {
      model: 'haiku',
      effort: 'low',
      label: `finalize:${SLUG}`,
      phase: 'Finalize',
      schema: FINALIZE_RESULT,
    },
  )
  if (!finalize || !finalize.ready) {
    const reason = finalize?.blockedReason || 'implementation-ready validator did not pass'
    return needsWork({ blocking: [reason], reviews: lastReviews })
  }
}

return {
  status: 'DONE',
  docPath: DOC,
  rfcNumber: draft.rfcNumber,
  outputType: OUTPUT,
  verdict,
  preexisting: dedupe(PREEXISTING),
  findings: ALL_FINDINGS,
  residualOpenQuestions: draft.residualOpenQuestions || [],
  rebutted: REBUTTED,
  mustFixCounts,
  judged: JUDGED,
  deferred: DEFERRED,
  settled: SETTLED,
  reviewSummary: summaryOf(lastReviews),
  codexFallbacks: FALLBACKS,
}
