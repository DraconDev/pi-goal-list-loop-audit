# audit/ — index

Every shipped change carries an audit doc here (named `<TOPIC>-<date>.md`,
plus a `v0.34.x-<TOPIC>.md` symlink for versioned docs). Older docs
(≤ 2026-08-06) live in `audit/archive/`.

## Recent reviews

- [Plugin audit, 2 December 2026](PLUGIN-AUDIT-2026-12-02.md) covers public mirror contents, release validation, verification receipts and terminal report fidelity.

- [Objective summaries and completion-loop audit](OBJECTIVE-SUMMARY-AUDIT-2026-11-23.md) covers the terminal card, audit settlement and decision auto-selection.

- [The audit that never completes — 10 November 2026](audit-no-progress-2026-11-10/README.md): an audit whose plan quota was gone for good re-armed a five-minute timer at every attempt — the lane ignored the provider's quoted reset, had no no-progress stop at all (`unbounded` at attempt 501), and the retry re-walked the burned cursor instead of using a configured fallback; a quoted reset is now waited for, six hours without a verdict stops and asks, a dead model asks in thirty minutes, and the five-minute retry re-resolves candidates while keeping the episode clock.
- [The audit lane reads the recorded failure class — 10 November 2026](auditor-lane-class-2026-11-10/README.md): the lane decisions re-parsed the raw text while the lane already recorded a typed class, so v0.39.67's widened text test called an auditor-owned crash a provider wall and switched off the slowdown marker, the 24h horizon and the one-shot for exactly the failures they were built for; the class decides now, and the shipped 0.39.65 still carried the final-audit dead end fixed in 0.39.66.
- [Concurrency wall retried, all errors retryable — 9 November 2026](concurrency-wall-retry-2026-11-09/README.md): `tier_limit_exceeded` arrives as HTTP 400 and was one rewording from the never-retried deterministic bucket; its `resets <ISO>` deadline was parsed away, a concurrency wall now probes eagerly instead of sleeping to the reset, and `unknown` failures keep durable retry authority (strict predicate retained where 'retryable' was being used as 'recognized wall').
- [Parked completion audits — 9 November 2026](completion-audit-park-2026-11-09/README.md): a reload during staged admission consumed the one automatic retry at a contradictory gate (no compaction, no launch), and `Fix the auditor/session issue` was printed for causes that had nothing to fix; per-cause copy plus a `why:` line on the card.
- [Saved goal projections and restore-as-new — 9 November 2026](recovery-projection-truth-2026-11-09/README.md): GitHub #62 — a leftover `goals/<id>.md` still read `Status: active` beside a `goal: null` snapshot; `/goal recover` classifies every saved record and prints a round-trip-checked restore-as-new recipe; the contract round trip no longer accumulates `Done when:` markers.
- [Completion reports for human eyes — 7 November 2026](completion-structure-gate-2026-11-07/README.md): multi-area `complete_goal` claims are refused without `findingGroups`/`gateRows`; the density lint annotated the tab-hero claim and shipped it anyway.
- [Project audit — 6 November 2026](PROJECT-AUDIT-2026-11-06.md): report-only one-pass audit of 0.39.62 + Unreleased; no blocking defects; INDEX/note/contract hygiene + unrun-gate honesty (tsc + full suite not claimed under contention).
- [Dropped connection gets durable retry — 5 November 2026](transport-failure-durable-retry-2026-11-05/README.md): vocabulary-only transport fix (`TRANSPORT_FAILURE`) + empty-response durable authority; eager/durable predicate agreement pinned.
- [Tweak card quote blocks — 5 November 2026](tweak-card-formatting-2026-11-05/README.md): `**From:**`/`**To:**` labelled quote blocks + plain-text downgrade; consent text verbatim, real `render()` evidence.
- [Operator surface — 31 October 2026](operator-surface-2026-10-31/README.md): six complaints fixed in v0.39.61 (recovery marker, tweak wall, wipe latency, list auto-advance, auditor label, stale-build banner).
- [Rework round scope and transient provider failures — 21 October 2026](REWORK-ROUND-SCOPE-2026-10-21.md): why the final audit re-ran whole test suites in a loop, the empty-provider-response classification fix, and the per-project evidence.
- [Final audit fallback recovery — 20 October 2026](FINAL-AUDIT-RECOVERY-2026-10-20.md): durable fallback cursors, prompt account-error recovery and a protected session-model last resort.
- [Release 0.39.42 — 20 October 2026](RELEASE-0-39-42-2026-10-20.md): completion audit recovery and a load-aware release gate, with the gate's host-relative budgets, the focused verification and the contract attempts.
- [Release 0.39.40 — 20 October 2026](RELEASE-0-39-40-2026-10-20.md): durable update checks, consent gates and shipped-doc guards, with the full release gate and the gated-tree manifest.
- [Task-list implementation — 19 October 2026](TASKLIST-IMPLEMENTATION-2026-10-19.md): six improvements and the suspicious-goal screenshot correction, with validation evidence.
- [Project review and task list — 19 October 2026](PROJECT-REVIEW-2026-10-19.md): six prioritized follow-ups with reproduction evidence.
- [Project audit — 19 October 2026](PROJECT-AUDIT-2026-10-19.md): carryover and resume durability corrections.
- [Documentation review — 19 October 2026](DOCS-REVIEW-2026-10-19.md): documentation and provenance review.

The checkout manifest identifies the local version; the npm registry is the
publication authority. Reports below certify only their recorded snapshots.

## Historical implementation and audits

**Release snapshot (2026-10-01):**
[RELEASE-0.38.106-2026-10-01.md](RELEASE-0.38.106-2026-10-01.md)
records versionless companion guidance, the refreshed store icon and npm/GitHub
publication. Local and GitHub full gates both passed 2,966 tests, one skip,
zero failures; all 133 published files match the reviewed source. The Pi store's
cached version/README is separately recorded as external indexing behavior.

**Follow-up implementation (2026-10-01):**
[POST-FIX-IMPLEMENTATION-2026-10-01.md](POST-FIX-IMPLEMENTATION-2026-10-01.md)
closes AF-1, AF-2 and AF-3: selector failures retain authority and defer writes,
identity failures retain cleanup obligations, and replay merges acknowledgements
without erasing reentrant enqueues. Full release check passed: 2,965 pass,
one skip, zero failures across 321 files, including installed-tarball checks.
All 479 captured source files remained unchanged. The historical
[POST-FIX-AUDIT-2026-10-01.md](POST-FIX-AUDIT-2026-10-01.md)
and its original evidence remain unchanged; the new implementation report
records acceptance coverage, the exit-race correction and verification limits.

**Project review (2026-09-30):**
[FULL-PROJECT-AUDIT-2026-09-30.md](FULL-PROJECT-AUDIT-2026-09-30.md)
reviews the actual v0.38.105 source tree, reproduces ownership, cleanup,
runner-interruption, and receipt-size defects, and prioritizes improvements
across runtime architecture, test isolation, compatibility, dependencies,
operator documentation, and release evidence. The report preserves the
audited baseline; current implementation status and targeted evidence are in
[IMPROVEMENT-IMPLEMENTATION-2026-09-30.md](IMPROVEMENT-IMPLEMENTATION-2026-09-30.md) — completed; release check: 2,928 pass, one skip, zero failures.
The complete release gate passed against that implementation. A fresh
[POST-IMPLEMENTATION-AUDIT-2026-09-30.md](POST-IMPLEMENTATION-AUDIT-2026-09-30.md)
reproduces three remaining owned defects (two HIGH, one MEDIUM): canary
rejections do not abort requests, failed process registration can report clean
cleanup, and an unreadable outbox can lose an earlier pending summary.
Reproduction scripts, observations, fresh focused checks and repair acceptance
criteria are retained with that report. The three original trigger-specific
repairs are recorded in
[ACTIONABLES-IMPLEMENTATION-2026-10-01.md](ACTIONABLES-IMPLEMENTATION-2026-10-01.md):
2,948 tests pass, one skip, zero failures, and the complete release gate passes
against unchanged source, including the installed-tarball smoke. The upstream
Pi dependency advisory remains separately recorded.

**Historical review (2026-09-29):**
[FULL-AUDIT-2026-09-29.md](FULL-AUDIT-2026-09-29.md) reports 11 fixed
findings (3 HIGH, 6 MEDIUM, 2 LOW), one stale-test correction, and four LOW
findings explicitly left open. It includes a follow-up heartbeat review and
lists remaining coverage gaps, including the shield. Its v0.38.109 → v0.38.110
label does not match the manifest audited on September 30; its result is
historical context and cannot certify the current tree. The report itself is
preserved unchanged.

**Historical (2026-09-27):**
- `ENDLESS-AUDIT-CONVERGENCE-2026-09-27.md` — why goals never converged: hellhunter 8 reviews / 8 disapproved at 63h 39m, neonbreak 13/13, football 4/4 (load 112.26). Non-terminating, not slow. The brief scoped objections to the **repository** instead of the **change**, and the surface was self-feeding (each disapproval grew the 148KB findings ledger that the next round then audited — football's round-4 demand was "close L31, L32, L33, L117"). Fix: `CHANGE SCOPE` (blocking = defect in changed paths / unverified contract item / regression from this change; pre-existing debt advisory only; the auditor's own prior findings are inputs to re-check, not new targets), `WHAT APPROVED MEANS` (a reachable, checkable bar), `REWORK ROUND` (round N asks whether the PRIOR objections are closed; a new in-scope defect still blocks). Tier resolver deliberately left alone — the falsification round is where the real defects were caught. 167/167 across 12 auditor suites, `tsc` clean. Not yet proven against the field; no circuit breaker yet
- `NON-DESTRUCTIVE-AUDIT-TOOL-TIMEOUT-2026-09-26.md` — why audits stopped landing: measured 612 attempts fleet-wide (median 102s; 22% failure in the last 48h), dominant class being a `bash` verification step blowing the 5m per-tool budget and the watchdog killing the **whole** attempt — one died at 23min holding 64 completed tool calls. Worker now cancels the over-budget tool, resumes with a brief carrying the completed calls, and the parent holds its hard kill for `TOOL_CANCEL_GRACE_MS`. Approval guard refuses an approving verdict from a verification-incomplete attempt as retryable infra (never a fake disapproval). Also fixed torn `progress.json` telemetry reads failing healthy audits (3/6 → 10/10 on the pinned flaky test); gate 2396 pass / 0 fail, `tsc` clean

**Historical (2026-09-13):**
- `GLLA-DELEGATE-AND-DRAFT-STAGING-2026-09-13.md` — v0.38.53: packaged consent-safe `glla-delegate` skill, supplied-list handling, verified draft staging, real packed-tarball Pi loader probe, and release gate evidence

**2026-09-12:**
- `SECOND-GEMINI-SUMMARY-GAP-2026-09-12.md` — v0.38.52: five more Antigravity screenshots, ranked steal table; adopted the gate-inventory table (Quality Gate | Scope | Status | Notes, derived statuses) + per-finding `Test Results:` lines; emoji/hash close rejected, archive-only close preserved
- `BARE-LIST-DRAFT-2026-09-12.md` — v0.38.51: bare `/list` drafts from context like bare `/goal` (user note 2026-09-12, user chose always-draft); `/list show` stays the viewer; stale guard mirrors the empty-goal path
- `FRESH-AUDIT-PASS-2026-09-11.md` — v0.38.49: three-scout pass on v0.38.48, six FIX (prompt batch/gate drift, README verify path, docs versions/voice, summary-gate segmentation, task-tool honesty, sidecar pending boundary), no DECIDE; gate 2121 pass / 0 fail
- `CODEX-SUMMARY-2026-09-09.md` — v0.38.39: uniform-`•` terminal voice, machine paths to archive, selective Next, `+`-boundary cut
- `ELAPSED-DUPLICATION-PR47-2026-09-09.md` — v0.38.38: setStatus timer cut (card keeps it), PR #47 closed with per-piece verdicts + re-sync command; no open PRs
- `HUMAN-VOICE-SUMMARY-2026-09-08.md` — v0.38.36/v0.38.37: Codex-style terminal summaries (field 20260908_223522/223523) — clause-boundary cuts, verdict-only counts, plain-voice pending, then bullets + `leftOut` non-do after the 2026-09-08 disapproval; gate 2040 pass / 0 fail
- `UI-CARD-CLOSED-2026-09-08.md` — v0.38.35: closed card + smart summary (field 20260908_220808) — clause-boundary objective cut, steady-state inherited model row dropped, every tail closes with `└─`; gate 2037 pass / 0 fail
- `COMPLETION-COMMUNICATION-2026-09-08.md` — v0.38.34: queued audit claims are explicitly nonterminal; verified approval posts one outcome-first summary into durable chat without an LLM wake; fair replay rotation; five stale assertions refreshed; gate 2034 pass / 0 fail
- `FRESH-AUDIT-PASS-2026-09-08.md` — v0.38.30–v0.38.33: three-scout fresh pass, nine LOW fixes + two DECIDE raised and decided (migrate-on-read, normalize); v0.38.31 follow-up from field screenshot 20260908_180721 — overdue wait-pauses name the recovery timer instead of promising `resuming now` forever, generic wait tail removed; v0.38.32 ships the migrate-on-read backfill (`backfillSupersededObjections` wired into `liveDisapproval`, add-only + idempotent); v0.38.33 normalizes the findings.md indent convention (counters + fan-out agree on optional leading indent)
- `FRESH-AUDIT-PASS-2026-09-10.md` — v0.38.45: three-scout pass on v0.38.44, 16 FIX (spawn hardening, version honesty, recorded-facts Next, content-keyed approval redelivery) + 1 open DECIDE (idle-session version visibility)
- `TASK-ATOMICITY-GATE-2026-09-11.md` — v0.38.48: atomic `update_task_batch` (validate → verify → persist once), `complete_goal` pending-task gate naming open items, `record_goal_judgment` + `taskId` deferral exemption; pre-existing cross-file ownership-plane poison documented (out of scope)
- `PROMPT-LAYERS-2026-09-11.md` — v0.38.47: skeleton + on-demand detail layers (3 conditional continuation details, loud failures, ~10% render saving)
- `RICH-TERMINAL-SUMMARY-2026-09-11.md` — v0.38.46: Antigravity-style terminal voice (field screenshots 20260911_003839/003903/003907) — Done headline, numbered Key Findings, Verification table, Next section; archive carries the same rich markdown over the verbatim six-label record
- `GEMINI-SUMMARY-GAP-2026-09-11.md` — v0.38.50 survey: four Gemini report screenshots inventoried (A/B/C/D) + 10-row ranked steal table; adopted grouped nested findings with path:line evidence, request-echo headline, duration line, 4+-group auto-table, budgets 12/400/6
- `CROSS-HARNESS-SURVEY-2026-09-11.md` — goal 20260911105735-wm1qh5: fresh 7-lane survey (pi-goal-x delta, codex delta, claude-code/grok-build/deepseek-harness/kimi-code fresh, Antigravity+ZCode docs pass); per-harness sections + 20-row ranked steal table with GLLA mappings; closed-source verdict (UX conventions only, nothing overturns a design decision)
- `UI-CARD-COMPACTNESS-2026-09-08.md` — v0.38.29: active recovery is one compact card row; the footer no longer repeats the full recovery report; judgment prose is bounded and Markdown wrappers stay out of the headline
- `UI-PROVENANCE-CLOSURE-2026-09-08.md` — v0.38.28: duplicate primary/handled-turn provenance hidden; terminal provenance connector closes with `└─` instead of dangling `│`/`├─`
- `PR-45-46-DISPOSITION-2026-09-08.md` — v0.38.27: selective native port of Bjynt's PRs #45/#46 (`/loop pause` soft-hold + widget subtask count, both pinned); `auditTasks` + `bypassTriggered` held with rationale, malformed auditor line dropped
- `POST-OBJECTIVE-SUMMARY-2026-09-07.md` — v0.38.25 (+v0.38.26 store-cap fix): cross-harness end-of-run survey (Codex CLI, Claude Code, pi-goal-x) + chosen shape; ONE canonical approval builder, audit-goal counts line, persist + replay on next live contact (field: 12ddoy record perfect, delivery silent)
- `AUDIT-PASS-2026-09-07.md` — v0.38.24: full display/lifecycle/settings audit pass (goal `20260907131550-12ddoy`), 44 findings → 0 open; head-owns-liveness + exceptions-only `quiet` default (user-grilled); send-side abort-latch guards, zombie closure-routing, ownership compare-and-swap, auditor inherit/clear parity, `stallShortWords` 0 = off, arg-aware fallbacks gate
- `BELOW-CHAT-LIFESIGN-2026-09-07.md` — v0.38.23: forced `belowEditor` pin (swap fix), extension-meta footers deleted (`N queued` kept), Option-2 single-line glyph rows (header gone, ids stay in `/glla agents`), evidence-gated breathing head + `stream {age}` readout, semantic ramp on head + rows only (queued caps amber, monochrome = shape + number)

**Earlier (2026-09-05):**
- `SUBAGENT-DISPLAY-UNIFICATION-2026-09-05.md` — v0.38.22: `subagentDisplayRichness` (`rich` default / `compact` / `quiet`, HUNG never silent) + bucketed rich lines + task-linkage header (header removed in v0.38.23 — head already names the objective); upstream triple-render/order-swap filed as nicobailon/pi-subagents#1931; README coexistence guidance

**Earlier (2026-09-04):**
- `OBJECTION-PINNING-2026-09-04.md` — v0.38.21: PR #43 merged (observability, defaults kept) + disapproval round scoping (`superseded`/`supersededBy`, `liveDisapproval`, shared `appendAuditVerdict`, settled-rounds prompt line); honest scope — full-report surfacing already shipped in v0.35.x, this slice adds the missing round scoping; behavioral fail-before + 3/3 stable
- `ANTIGRAVITY-TEAMWORK-PREVIEW-2026-09-04.md` — read-only survey: two-phase interview→autonomous teams, artifact handoffs, integrity modes, falsifier-paired search + pitfall registry, self-succession, $916.92/OS-run cost honesty; verdict is selective-borrow (per-repo pitfall registry) not adoption — Teamwork's own spend numbers validate GLLA's cheap-brief + park-default bias
- `APPROVAL-NOTIFY-CLEANUP-2026-09-04.md` — v0.38.20 shipped: approval chat is outcome + ≤2 details + approval + record pointer, stale pre-verdict `Next:` stripped on all three `✓ done` paths; 19:20 field forensics (9.5-min audit disproves complete-before-verify, `…` cuts are word-boundary by design, tab runs pre-v0.38.18 code so `/reload`)
- `DISAPPROVAL-RESPONSE-DISPATCH-AND-WAITING-2026-09-04.md` — v0.38.19 shipped: busy-but-silent bypass sends the owed marker into pi's followUp queue after 5m of zero stream (track 2 root cause, not the aborter); `auditorDisplayPhase` projects awaiting-verdict only while auditing (track 3 state clear); both with empirical fail-before MockPi tests
- `COMPLETION-LIFECYCLE-TRILOGY-2026-09-04.md` — v0.38.18 shipped: pipe-syntax pipelines run shell-free (track 1), never-streamed turns park on first abort + honest rearm message (track 2), detached approval closes the transcript via fire-once followUp notice (track 3)
- `SUBAGENT-DIALECT-2026-09-04.md` — v0.38.16 shipped: prompts/strings speak the live `subagent` tool + `bg_wait` settle (dead tintinweb `Agent`/`get_subagent_result` gone); `isSubagentProviderFailure` matches the live names; tintinweb stays retired, pi-subagents 0.65 gets its own canary'd eval
- `PAUSE-ANTI-CONFABULATION-2026-09-04.md` — v0.38.15 shipped: `pause_goal` refuses blocker claims that name a missing GLLA tool (the call dispatching proves the batch landed) unless pi's own `Tool X not found` is quoted; new-tab incident forensics (zero tool errors, both claims disproven)
- `HUMAN-BRIEF-2026-09-04.md` — v0.38.14 shipped: every `✓ done` is now a human briefing (outcome-led, filler labels dropped, `none — <content>` keeps the content); placeholders never leak; pre-archive rule + prefix-strip fix documented
- `COMPLETION-SUMMARY-2026-09-04.md` — v0.38.13 shipped: the `✓ done` chat notify carries the six labels as one fact per line with word-boundary cuts (never `0 o…` mid-word again); single-line kept for widget + external; caught + fixed a post-archive null crash that swallowed the notify
- `LAST-WINS-2026-09-04.md` — v0.38.12 shipped: newest main session auto-takes the state root (old stands down, never signaled); `/goal start` replaces without dialog; archival failure never refuses the new objective (old preserved in ledger)
- `OWNER-TAKEOVER-2026-09-03.md` — v0.38.11 shipped: `/glla owner` inspection + consented `/glla takeover` (dead/recycled reclaim silent, live owner SIGTERMed after confirm + verified exit, never claim a survivor)
- `COMPACTOR-HANDOFF-2026-09-03.md` — v0.38.10 shipped: emergency-only compactor (chain → verified-free plan B → skip), prompt-in/text-out worker, warm handoff in resync+banner, desktop page on refuse
- `OVERCAP-STRATEGY-2026-09-03.md` — v0.38.9 shipped: the three rungs stated in order (trim always-on, guarded rotation, /new backstop) + viability ranking; ladder skips stale /compact retry; behavioral chain pins
- `TUI-DENSITY-2026-09-03.md` — v0.38.8 shipped: widget audits row, paused-status tally, ladder reflow, settings tab counts; before/after captures + 80-col pin
- `SESSION-VISIBILITY-2026-09-03.md` — v0.38.7 shipped: load-hold recovery banner (objective + next task + tally + resume from disk) + durable verdict tally on status line and /goal status; reload sessions answer "are we progressing?"
- `STARVATION-LADDER-2026-09-03.md` — v0.38.6 shipped: compact-first nudge at 85%, over-cap ladder (/compact retry / larger model / /new+resume + no-LLM backstop), send choke-point refuse, sticky refuse while ≥90%; 5-path ladder answers the over-cap question
- `DELTA-ONLY-CONTINUATION-2026-09-03.md` — v0.38.5 shipped: steady-state goal continuation is marker-only 45 chars (history holds state), resync+marker after compact, full 23k only on first-send/dirty (repair/recovery/audit); 1824 pass
- `CACHE-CRITICAL-ADDENDUM-2026-09-03.md` — cache-critical addendum: why a naked ≤160-char followUp marker would break GLLA (no `before_agent_start` systemPrompt authority) vs pi-goal-x `system.cache_control` + marker (45 chars vs GLLA 21–40k); A2 downgraded to CONDITIONAL paired, measured gate
- `ANTIGRAVITY-CODEX-CLAUDE-PI-GOAL-X-2026-09-03.md` — 4-harness keep-checking comparison vs GLLA ContinuousSupervisor 250ms→15s: Antigravity poll-only already ported, Codex smooth (compact prompt + 50ms idle gate, no heartbeat/auditor), Claude transcript + branch/plan lessons, pi-goal-x contender typed-revision/marker brevity — unified table + §6 borrow ranking (A8→A2→A1) — **errata: A2 now conditional per addendum**

**Historical (2026-09-02):**
- `AVO-DEEP-DIVE-2026-09-02.md` — full paper+blog read of NVIDIA AVO (2603.24517 + 2026-08-21 ARC-AGI-3): Vary(Pt)=Agent(Pt,K,f), 40 versions/500 dirs in 7d B200, supervisor = conditional trajectory review, MHA+3.5%/FA4+10.5% → GQA 30-min transfer, vs PR #22/#36 map
- `v0.38.4` — `USER_INPUT_WAIT` zombie stand-down (PR #36 10-line slice): `pause_goal`/`propose_*`/`list_add`/`ask_user_question` stand down `BUSY+zero-stream` abort with own ledger `zombie_run_stood_down_user_input`; AVO+PRs closed

**2026-09-01:**
- `PR-AVO-DISPOSITION-2026-09-01.md` — read-only disposition of PRs #22/#36; neither merge as-is, selective stagnation/zombie ports only
- `CROSS-HARNESS-REVIEW-2026-09-01.md` — cross-harness review (pi-goal-x / dgoal / until-done / codex-goal / pi-goal / better-goal + Codex/Claude/DeepSeek hosts; 9 GLLA-owned deltas, 6 now / 4 defer)
- `SUBAGENT-PACKAGE-SELECTION-2026-09-01.md` — power-max audit of five subagent/orchestration packages; pin `pi-subagents@0.62.0` for GLLA
- `LIST-CONTINUOUS-HANDOFF-2026-09-01.md` — automatic handoff from successful standalone completion, waiting-queue `/glla resume`, and settle/fence regressions

**Previous (2026-08-31):**
- `LIVE-ACTIVITY-AND-RESUME-2026-08-31.md` — generation-scoped activity cleanup, real `/glla resume` host evidence, uniform auditor recovery, and queued-list disposition
- `UI-REPAINT-AND-AUDITOR-PROMPT-2026-08-31.md` — durable UI repaint bypass and escaped detached-auditor payload boundaries; Codex-informed follow-up
- `EXPLORE-CHILD-SESSION-TRIAGE-2026-08-29.md` — MMX-corroborated loadable Explore-session triage; fixed GLLA's exact child-transcript correlation while leaving Pi/pi-subagents session-picker ownership unchanged
- `LIST-STALL-REPRODUCTION-2026-08-29.md` — MockPi reproduction of the screenshot-shaped waiting queue and list-completion cascade; no confirmed GLLA-owned stall
- `AUDITOR-PARKED-NO-VERDICT-DISPOSITION-2026-08-29.md` — durable parked/no-verdict recovery validation and explicit provider-boundary disposition
- `PR-37-PROMPT-POLICY-ADAPTATION-2026-08-29.md` — read-only PR #37 review; current-main adaptation of explicit prompt-policy terminal handling

**Previous (2026-08-28):**
- `PI-GOAL-X-COMPARISON-2026-08-27.md` — fresh-clone full-repository comparison, transferable lessons, cautions, and non-adoption follow-up candidates

**Previous (2026-08-25):**
- `AUDITOR-BLANK-UNTIL-RESUME-2026-08-25.md` — objective/status remains visible while stale auditor context waits for continuation consent; v0.35.63
- `SUBAGENT-HOST-BOUNDARY-2026-08-25.md` — fail-closed child-session ownership and preserved host telemetry; v0.35.62
- `LIST-QUEUE-VISIBILITY-2026-08-25.md` — durable queue hydration and queue-only status/widget convergence across silent host replacement; v0.35.61
- `GETTICK-TOOL-VISIBILITY-2026-08-25.md` — pre-turn GLLA tool self-heal for the parked-objective / `Tool pause_goal not found` race; v0.35.60

**Previous (2026-08-21):**
- `EXTENSION-AUDIT-2026-08-21.md` — full package/runtime, lifecycle, prompt/trust-boundary, test/release survey; v0.35.14 hardening and deferred architecture ledger

**2026-08-19:**
- `GLLA-MENU-PRESENTATION-2026-08-19.md` — `/glla` menu noise review: literal session-model ref on inherited rows, composite-chain overflow, two-tab proposal (Status / About)
- `AUDIT-POLICY-CONTROLS-2026-08-19.md` — four-mode postaudit cadence contract: `none` / `completion-only` / `every-n-tasks` / `periodic` (default `completion-only`)
- `COMPLETION-SUMMARY-POLICY-2026-08-19.md` — six-label recap shape (Outcome / Changed / Evidence / Tests / Unresolved / Next) shipped in v0.35.5
- `LONG-TERM-PREFERENCES-POLICY-2026-08-19.md` — typed-boundary policy: current explicit intent > typed project setting > typed global setting > product default; landed as v0.35.6 regression pins
- `EXPLORE-SESSION-RETENTION-2026-08-19.md` — Explore-session provenance + retention boundaries
- `OBJECTIVE-INTEGRITY-2026-08-19.md` — small follow-up from the parallel integrity survey
- `CONTINUATION-DISPATCH-RELIABILITY-2026-08-19.md` — accepted-but-no-turn-start investigation, bounded retry, fence against upstream Pi replacement

**Validation / live evidence (2026-08-17):**
- `AUDITOR-LIVE-VALIDATION-2026-08-17.md` — auditor subprocess read-only allowlist + independence contract
- `FALLBACK-UNIFICATION-2026-08-17.md` — unified fallback chain walk across main / drafter / auditor / subagents
- `HOST-SESSION-LOST-CAPTURE-2026-08-17.md` — accepted-but-no-turn-start capture
- `LONG-RUNNING-PROFILE-2026-08-17.md` — long-running profile / live auditor clock (v0.35.3)

## v0.35.x release trail

| Version | Date | Audit doc | What landed |
|---|---|---|---|
| v0.35.63 | 2026-08-25 | `AUDITOR-BLANK-UNTIL-RESUME-2026-08-25.md` | objective/status stays visible while stale auditor context waits for continuation consent |
| v0.35.62 | 2026-08-25 | `SUBAGENT-HOST-BOUNDARY-2026-08-25.md` | fail-closed child-session ownership and preserved host telemetry |
| v0.35.61 | 2026-08-25 | `LIST-QUEUE-VISIBILITY-2026-08-25.md` | durable queue hydration and queue-only status/widget convergence across silent host replacement |
| v0.35.60 | 2026-08-25 | `GETTICK-TOOL-VISIBILITY-2026-08-25.md` | pre-turn agent-tool registration/self-heal; closes the `pause_goal not found` parked-objective race |
| v0.35.14 | 2026-08-21 | `EXTENSION-AUDIT-2026-08-21.md` | full extension audit; shell-free verification, lifecycle fencing, evidence/verdict hardening, ID validation, branch guard, release CI |
| v0.35.6 | 2026-08-19 | `LONG-TERM-PREFERENCES-POLICY-2026-08-19.md` | typed-boundary regression pins; conversation / completion / auditor / Explore transcripts cannot land in settings storage |
| v0.35.5 | 2026-08-19 | `COMPLETION-SUMMARY-POLICY-2026-08-19.md` | `complete_goal` schema adopts the six-label recap |
| v0.35.4 | 2026-08-16 | `CONTINUATION-DISPATCH-RELIABILITY-2026-08-19.md` (follow-up) | auditor reports in continuation prompts; repair-loop closure |
| v0.35.3 | 2026-08-15 | `LONG-RUNNING-PROFILE-2026-08-17.md` | live auditor clock and clearer recovery timing |
| v0.35.2 | 2026-08-15 | — | role-specific agent settings and compact values |
| v0.35.1 | 2026-08-15 | — | drafter agent controls and settings taxonomy |
| v0.35.0 | 2026-08-15 | — | explicit designer routing and drafting recovery |

## Versioned docs (v0.34.x symlinks → canonical doc)

| Version | Symlink | Canonical doc |
|---|---|---|
| v0.34.92 | v0.34.92-QUOTA-PROMPT-REMOVED.md | QUOTA-PROMPT-REMOVED-2026-08-08.md |
| v0.34.93 | v0.34.93-FORBIDDEN-MODEL-GATE.md | FORBIDDEN-MODEL-GATE-2026-08-08.md |
| v0.34.94 | v0.34.94-HOST-SESSION-LOST-SELF-HEAL.md | HOST-SESSION-LOST-SELF-HEAL-2026-08-08.md |
| v0.34.95 | v0.34.95-STATUS-TRANSPARENCY.md | STATUS-TRANSPARENCY-2026-08-08.md |
| v0.34.96 | v0.34.96-ABORTED-VS-COMPLETE.md | ABORTED-VS-COMPLETE-2026-08-08.md |
| v0.34.97 | v0.34.97-COMPACTION-VISIBLE.md | COMPACTION-VISIBLE-2026-08-08.md |
| v0.34.98 | v0.34.98-PAUSED-DECISION-SURFACE.md | PAUSED-DECISION-SURFACE-2026-08-08.md |
| v0.34.99 | v0.34.99-QUOTA-PROMPT-VERBOSITY.md | QUOTA-PROMPT-VERBOSITY-2026-08-08.md |
| v0.34.100 | v0.34.100-AUDITOR-SILENT-DEFAULT.md | AUDITOR-SILENT-DEFAULT-2026-08-08.md |
| v0.34.101 | v0.34.101-AUDITOR-AS-SUBAGENT-DESIGN.md | AUDITOR-AS-SUBAGENT-DESIGN.md |
| v0.34.102 | v0.34.102-FIELD-REPORT-TRIPLE-FIX.md | FIELD-REPORT-TRIPLE-FIX-2026-08-08.md |
| v0.34.103 | v0.34.103-REPLACE-RESUME-INTENT.md | REPLACE-RESUME-INTENT-2026-08-08.md |
| v0.34.104 | v0.34.104-IMAGE1-LIST-STALL-AND-COUNT-FIX.md | IMAGE1-LIST-STALL-AND-COUNT-FIX-2026-08-08.md |
| v0.34.105 | v0.34.105-SUBAGENT-HANG-WATCHDOG-QUOTA-BLINDSPOT.md | SUBAGENT-HANG-WATCHDOG-QUOTA-BLINDSPOT-2026-08-08.md |
| v0.34.108 | v0.34.108-GUIDANCE-LITERALS-AND-DEAD-CODE.md | GUIDANCE-LITERALS-AND-DEAD-CODE-2026-08-08.md |
| v0.34.109 | v0.34.109-GOAL-STATE-EXTRACTION.md | GOAL-STATE-EXTRACTION-2026-08-08.md |
| v0.34.110 | v0.34.110-GOAL-COMMANDS-EXTRACTION.md | GOAL-COMMANDS-EXTRACTION-2026-08-08.md |
| v0.34.111 | v0.34.111-GOAL-RECOVERY-EXTRACTION.md | GOAL-RECOVERY-EXTRACTION-2026-08-09.md |
| v0.34.112 | v0.34.112-GOAL-HEARTBEAT-EXTRACTION.md | GOAL-HEARTBEAT-EXTRACTION-2026-08-09.md |
| v0.34.113 | v0.34.113-GOAL-CONTINUATION-EXTRACTION.md | GOAL-CONTINUATION-EXTRACTION-2026-08-09.md |
| v0.34.114 | v0.34.114-GOAL-INSTALLER-THINNING.md | GOAL-INSTALLER-THINNING-2026-08-09.md |
| v0.34.115 | v0.34.115-MODEL-PICKER-MULTI-SELECT.md | MODEL-PICKER-MULTI-SELECT-2026-08-09.md |
| v0.34.116 | v0.34.116-SESSION-COMPACT-FALLBACK.md | SESSION-COMPACT-FALLBACK-2026-08-09.md |
| v0.34.117 | v0.34.117-STALE-CTX-AUTO-RECOVERY.md | STALE-CTX-AUTO-RECOVERY-2026-08-09.md |
| v0.34.118 | v0.34.118-BACKUPS-PICKER.md | BACKUPS-PICKER-2026-08-09.md |
| v0.34.119 | v0.34.119-NOTE-REMAINING-TRIAGE.md | NOTE-REMAINING-TRIAGE-2026-08-09.md |
| v0.34.121 | v0.34.121-NOTE-REMAINING-TRIAGE.md | NOTE-REMAINING-TRIAGE-2026-08-09.md |
| v0.34.121 | v0.34.121-HOST-SESSION-LOST.md | HOST-SESSION-LOST-2026-08-10.md |
| v0.34.121 | v0.34.121-PAUSED-WORKING-UI.md | PAUSED-WORKING-UI-2026-08-10.md |
| v0.34.121 | v0.34.121-DETACHED-AUDITOR-STATUS.md | DETACHED-AUDITOR-STATUS-2026-08-10.md |
| external reviews | EXTERNAL-REVIEWS-2026-08-09.md | EXTERNAL-REVIEWS-2026-08-09.md |
| v0.34.120 | v0.34.120-OBJECTIVE-LIFECYCLE.md | OBJECTIVE-LIFECYCLE-2026-08-09.md |
| v0.34.121 | v0.34.121-OBJECTIVE-LIFECYCLE-FOLLOWUP.md | OBJECTIVE-LIFECYCLE-FOLLOWUP-2026-08-09.md |

## Topic index (canonical docs, newest first)

**2026-11-09**
- concurrency-wall-retry-2026-11-09/README.md — `tier_limit_exceeded`/concurrency wall retried promptly with its reset as an upper bound; `unknown` failures gain durable authority; strict predicate for compaction/auditor/card/hourly
- completion-audit-park-2026-11-09/README.md — parked completion audit: automatic recovery could not discharge pre-audit admission debt (claimed one-shot, zero launches); per-cause park copy + recorded `why:` on the card
- recovery-projection-truth-2026-11-09/README.md — GitHub #62: saved projections classified against live state, `/goal recover` + round-trip-checked restore-as-new recipe, symmetric contract introducers

**2026-11-07**
- completion-structure-gate-2026-11-07/README.md — multi-area completion claims refused without `findingGroups`/`gateRows`; breadth read from the recap AND durable `telemetry.files`; single-area work stays flat

**2026-11-06**
- PROJECT-AUDIT-2026-11-06.md — report-only one-pass audit of 0.39.62 + Unreleased (transport + tweak-card); no blocking defects; targeted 327 tests pass; tsc/full suite not claimed under host contention

**2026-11-05**
- transport-failure-durable-retry-2026-11-05/README.md — dropped-connection durable retry: `TRANSPORT_FAILURE` vocabulary + empty-response authority, refusal set unchanged
- tweak-card-formatting-2026-11-05/README.md — tweak/amendment Confirm cards as labelled quote blocks; plain-text downgrade for RPC hosts

**2026-10-31**
- operator-surface-2026-10-31/README.md — six operator-surface fixes shipped in v0.39.61 (recovery marker, tweak wall, wipe latency, list auto-advance, auditor label, stale-build banner)

**2026-09-01**
- PR-AVO-DISPOSITION-2026-09-01.md — PR #22/#36 AVO relevance, CI, lifecycle findings, and selective-port disposition
- CROSS-HARNESS-REVIEW-2026-09-01.md — cross-harness review (pi-goal-x/dgoal/until-done/codex-goal + Codex/Claude/DeepSeek hosts; 9 GLLA-owned deltas, pipe/health/heartbeat next)
- SUBAGENT-PACKAGE-SELECTION-2026-09-01.md — five-package power audit (pi-subagents 0.62.0 pinned, tintinweb/narumitw/dynamic-workflows/rpiv-advisor disposition) and README/external-recommendation updates
- LIST-CONTINUOUS-HANDOFF-2026-09-01.md — automatic standalone-goal/list handoff, waiting-queue `/glla resume`, and bounded successor settle

**2026-08-31**
- LIVE-ACTIVITY-AND-RESUME-2026-08-31.md — generation-scoped live activity, `/glla resume` RPC reproduction, auditor recovery, and queue disposition
- UI-REPAINT-AND-AUDITOR-PROMPT-2026-08-31.md — forced durable repaint and escaped auditor payload boundaries

**2026-08-29**
- EXPLORE-CHILD-SESSION-TRIAGE-2026-08-29.md — loadable Explore-session evidence, exact GLLA transcript correlation fix, and bounded screenshot attribution
- LIST-STALL-REPRODUCTION-2026-08-29.md — screenshot-shaped queue reproduction and explicit unresolved diagnostic gap
- PR-37-PROMPT-POLICY-ADAPTATION-2026-08-29.md — read-only PR #37 review and current-main adaptation; no blind cherry-pick

**2026-08-28**
- PI-GOAL-X-COMPARISON-2026-08-27.md — fresh-clone comparative learning audit; no runtime adoption

**2026-08-21**
- EXTENSION-AUDIT-2026-08-21.md — full extension survey, bounded hardening, and deferred architecture ledger

**2026-08-19**
- GLLA-MENU-PRESENTATION-2026-08-19.md — `/glla` menu noise review (literal session-model ref, composite-chain overflow) + Status / About tab proposal; no source change
- AUDIT-POLICY-CONTROLS-2026-08-19.md — four-mode postaudit cadence contract (`none` / `completion-only` / `every-n-tasks` / `periodic`); `auditCadence` is descriptive today, implementation deferred to a bounded feature pass
- COMPLETION-SUMMARY-POLICY-2026-08-19.md — six-label recap shape (Outcome / Changed / Evidence / Tests / Unresolved / Next); landed in v0.35.5
- LONG-TERM-PREFERENCES-POLICY-2026-08-19.md — typed-boundary policy: current explicit intent wins; landed in v0.35.6 as regression pins
- EXPLORE-SESSION-RETENTION-2026-08-19.md — Explore-session provenance + retention boundaries (Pi vs subagent vs glla own)
- OBJECTIVE-INTEGRITY-2026-08-19.md — small follow-up from the parallel integrity survey (buggy / previous-version objectives)
- CONTINUATION-DISPATCH-RELIABILITY-2026-08-19.md — accepted-but-no-turn-start investigation, bounded retry, fence against upstream Pi replacement

**2026-08-17**
- AUDITOR-LIVE-VALIDATION-2026-08-17.md — detached auditor subprocess read-only allowlist + independence contract
- FALLBACK-UNIFICATION-2026-08-17.md — unified fallback chain walk across main / drafter / auditor / subagents
- HOST-SESSION-LOST-CAPTURE-2026-08-17.md — accepted-but-no-turn-start capture and ledger wiring
- LONG-RUNNING-PROFILE-2026-08-17.md — live auditor clock and clearer recovery timing (v0.35.3)

**2026-08-15**
- PI-HOST-SESSION-REPLACEMENT-REQUEST-2026-08-15.md — Pi SDK boundary, requested event-safe replacement contract, and host acceptance tests
- CONTINUATION-APPROACH-COMPARISON-2026-08-15.md — Codex, Claude Code, and DeepSeek Harness continuation comparison and no-change decision

**2026-08-10**
- FAULTY-OBJECTIVE-RECOVERY-2026-08-10.md — provenance-first repair, non-recursive fallback queueing, and stale/auditor/continuation fences for suspicious objectives
- REVIEWER-ARCHIVE-METADATA-GUARD-2026-08-10.md — automatic postaudit no longer mines archived Objective/verification metadata into truncated, contract-less queue items; manual archive review remains available
- SESSION-START-AUDIT-RECOVERY-2026-08-10.md — validated fresh-session recovery for durable `recovery-pending` detached-auditor claims; ordinary cold starts remain held and Pi host replacement stays out of scope

**2026-08-09**
- NOTE-REMAINING-TRIAGE-2026-08-09.md — re-audit of every note.md item; summary canonicalization, whole-objective cancel, closure integration tests, truthful stale-ctx `/new` and subagent-transcript pi limitations, and 15-heading status matrix (v0.34.121)
- EXTERNAL-REVIEWS-2026-08-09.md — raw retrieval status and relevant ChatGPT review excerpts; Qwen HTTP 401 blocker
- OBJECTIVE-LIFECYCLE-2026-08-09.md — auto-close + final recap, one-active conflict choices, idempotent cancel/wipe, sidecar cleanup, and raw regression evidence (v0.34.120)
- OBJECTIVE-LIFECYCLE-FOLLOWUP-2026-08-09.md — closes the three auditor objections: active-loop cancel precedence, provider/dispatch wipe cleanup, and blank-start terminal closure (v0.34.121)
- HOST-SESSION-LOST-2026-08-10.md — correlates the new no-turn-start → stale-handle screenshots with raw ledger events and records the remaining pi-side replacement limitation
- PAUSED-WORKING-UI-2026-08-10.md — makes paused lifecycle ownership, queue/park state, last activity, and next transition explicit without changing lifecycle semantics
- DETACHED-AUDITOR-STATUS-2026-08-10.md — makes detached subprocess phase, evidence, freshness, verdict waiting, and next transition explicit while keeping MAIN supervising
- BACKUPS-PICKER-2026-08-09.md — dedicated Backups settings segment + ordered backup picker hides forbidden refs and removes no-op session/manual rows (v0.34.118)
- STALE-CTX-AUTO-RECOVERY-2026-08-09.md — programmatic /new on `isStaleApiError` so the user no longer has to type `/new` after pi's compact subsystem wedges (v0.34.117)
- SESSION-COMPACT-FALLBACK-2026-08-09.md — context-overflow classification + fallback chain walk when session_compact cannot release the prompt + /reload copy + stale-ctx one-liner (v0.34.116)
- MODEL-PICKER-MULTI-SELECT-2026-08-09.md — multi-select picker + unified model-selector + empty forbiddenModels default + subagentFallbacks chain (v0.34.115)
- GOAL-INSTALLER-THINNING-2026-08-09.md — decomposition step 6: goal.ts thin installer surface (v0.34.114)
- GOAL-CONTINUATION-EXTRACTION-2026-08-09.md — decomposition step 5: goal-continuation.ts extracted (v0.34.113)
- GOAL-HEARTBEAT-EXTRACTION-2026-08-09.md — decomposition step 4: goal-heartbeat.ts extracted (v0.34.112)
- GOAL-RECOVERY-EXTRACTION-2026-08-09.md — decomposition step 3: goal-recovery.ts extracted (v0.34.111)

**2026-08-08**
- GOAL-COMMANDS-EXTRACTION-2026-08-08.md — decomposition step 2: goal-commands.ts + goal-loop.ts extracted, zero behavior change (v0.34.110)
- GOAL-STATE-EXTRACTION-2026-08-08.md — decomposition step 1: goal-state.ts owns the state singleton (v0.34.109)
- GUIDANCE-LITERALS-AND-DEAD-CODE-2026-08-08.md — 7 guidance literals fixed + dead-code sweep + pin blind spot (v0.34.108)
- SUBAGENT-HANG-WATCHDOG-QUOTA-BLINDSPOT-2026-08-08.md — subagent hang watchdog blinded by main-model quota recovery (v0.34.105)
- IMAGE1-LIST-STALL-AND-COUNT-FIX-2026-08-08.md — list-stall settle window + completionSummary self-check (v0.34.104)
- REPLACE-RESUME-INTENT-2026-08-08.md — replace no longer cancels wait-goal resume (v0.34.103, GitHub #6)
- FIELD-REPORT-TRIPLE-FIX-2026-08-08.md — watchdog event-only fallback + recovering display + rearm no-turn diagnostic (v0.34.102)
- QUOTA-PROMPT-VERBOSITY-2026-08-08.md — quota-prompt verbosity (v0.34.99)
- PAUSED-DECISION-SURFACE-2026-08-08.md — paused decision surface (v0.34.98)
- COMPACTION-VISIBLE-2026-08-08.md — compaction visible state (v0.34.97)
- ABORTED-VS-COMPLETE-2026-08-08.md — aborted vs complete semantics (v0.34.96)
- STATUS-TRANSPARENCY-2026-08-08.md — status transparency (v0.34.95)
- HOST-SESSION-LOST-SELF-HEAL-2026-08-08.md — host-session-lost self-heal (v0.34.94)
- FORBIDDEN-MODEL-GATE-2026-08-08.md — forbidden-model gate (v0.34.93)
- QUOTA-PROMPT-REMOVED-2026-08-08.md — quota-prompt system removed (v0.34.92)
- AUDITOR-SILENT-DEFAULT-2026-08-08.md — auditor report-stream muted default (v0.34.100)
- END-OF-GOAL-RECAP-2026-08-08.md — end-of-goal recap rendering

**2026-08-07**
- AUDITOR-AS-SUBAGENT-DESIGN.md — auditor-as-subagent architecture (design only, v0.34.101)
- LOCAL-GOAL-LOOP-PLUGIN-AUDIT-2026-08-07.md — second local plugin audit
- AUDITOR-EAGER-RETRY-2026-08-07.md — auditor eager retry
- AUDITOR-PROGRESS-SIGNALS-2026-08-07.md — auditor progress signals
- CONFIRM-DRAFT-MARKDOWN-2026-08-07.md — confirm-draft markdown (GitHub #4)
- CONTEXT-STARVATION-REFUSE-2026-08-07.md — context-starvation refusal
- DEAD-COUNTDOWN-QUOTA-2026-08-07.md — dead countdown quota
- DESIGN-LIST-PARALLEL-2026-08-07.md — list parallel design
- HOST-SESSION-LOST-2026-08-07.md — host session lost
- HOURLY-QUOTA-PROBE-2026-08-07.md — hourly quota probe
- ID-INVALIDATION-2026-08-07.md — id invalidation
- INTERRUPT-DIDNT-CONTINUE-2026-08-07.md — interrupt didn't continue
- LIST-SUBTASKS-2026-08-07.md — list subtasks
- NO-TURN-START-RETRY-2026-08-07.md — no-turn-start retry (v0.34.88)
- QUOTA-WALL-REMOVED-2026-08-07.md — quota wall detection removed
- REVIEWER-ISSUE-MISPARSE-2026-08-07.md — reviewer issue misparse
- SHIELD-NON-ASCII-2026-08-07.md — shield non-ascii
- SPURIOUS-STALE-SELF-HEAL-2026-08-07.md — spurious stale self-heal
- STATUS-SURFACE-SEPARATION-2026-08-07.md — status surface separation
- STUCK-AUDITING-LATCH-2026-08-07.md — stuck auditing latch
- SUBAGENT-HANG-DETECTION-2026-08-07.md — subagent hang detection (v0.34.85)
- TERMINAL-GOAL-SUMMARY-2026-08-07.md — terminal goal summary

## Archive (≤ 2026-08-06, see audit/archive/)

- CHROME-EVALUATE-CAP-2026-08-06.md — chrome evaluate capability
- DEPLOYMENT-2026-08-06.md — deployment mechanics
- OPEN-ISSUES-2026-08-06.md — open issues tracker (superseded by GitHub issues)
- LOCAL-GOAL-LOOP-PLUGIN-AUDIT-2026-08-02.md — first local plugin audit
- WRONG-OR-NOT-PREMIUM-2026-07-28.md — wrong-or-not-premium analysis
- LONG-RUNNING-MODES.md — long-running modes research
- PARKED-IDEAS.md — parked ideas
- command-registration-routing.md — command registration routing notes
