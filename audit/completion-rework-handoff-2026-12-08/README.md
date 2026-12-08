# Completion rework and provider recovery

An operator reported a goal that showed all tasks checked off while completion stayed pending. The journal recorded five substantive rejections across the run. Task completion tracks the executor checklist. An independent approval and durable archive close the goal.

## GLLA findings

- The detached rework request instructed the reviewer to read the prior objections in the goal Markdown. That projection contained verdict dates and models. The latest saved report contained the specific correction the reviewer needed to check. The brief now carries a bounded, escaped excerpt from the latest live disapproval for the current objective revision, using the same correction parser as the status card. Superseded objections, quoted evidence, and provider payloads are excluded from the corrections.
- The worker returned `server_is_overloaded` without an HTTP status. GLLA recorded it as `no-verdict`, entering recovery for a failed audit round. Detached result validation now recognizes the same positive provider evidence as candidate fallback. Worker exits and missing verdict markers retain their existing classification.

## Field dispositions

- A Chromium screenshot before a route change in `<project>/scripts/journey-progression.mjs` caused a required browser check to time out. The downstream journey passed all 22 milestones per engine after the in-step captures were removed and the Chromium run was retried. Later Guild layout and countdown test findings belong to the downstream release.
- The provider emitted overload and rate-limit errors before a later attempt returned a verdict. The stored claim survived the interruptions, and an acknowledged executor turn followed the next disapproval. GLLA owns retry routing. Provider capacity is external.
- The status card can display `EXECUTION UNCONFIRMED` between worker events. The live label requires recent worker evidence. The recorded worker continued reporting activity and eventually returned a verdict.

Regression coverage reproduces the absent corrections and overload classification and checks that rework excludes settled revisions and quoted findings. [Rework regression tests](../../tests/rework-round-scope.test.ts)

## Follow-up

Fixture replay found that a failed pre-audit command could retire the open review and that repeated failures could evict it. Gate results now leave the review available. The detached request uses the same current-revision history for open corrections, shield gaps, and falsification scope. A captured worker request verifies that a contract revision restarts the falsification streak. [Detached worker tests](../../tests/auditor-process.test.ts)

Worker result validation, candidate fallback, and durable recovery use one failure classifier. The regression exercises overload, transport interruption, context exhaustion, a watchdog timeout, and a worker exit containing an HTTP error from stderr. It checks the resulting decision to continue the prior transcript or start fresh. [Rework and recovery tests](../../tests/rework-round-scope.test.ts)
