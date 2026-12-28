---
name: review-fix
description: Coordinate an explicitly requested bounded local review/fix cycle with revision-pinned evidence, permission-gated verification, and human handoffs.
---

# Review and Fix

Use `pr_cycle` only when the user requests both review and repair. Keep procedures in `review-pr` and `fix-pr`; the controller decides when they run and stop.

- Start with the original request, a locally available comparison base, and the exact authorized verification command. Read the PR description and relevant discussion first. The checkout must be clean. The default limits are three review rounds, ten minutes, and sixty reserved provider requests.
- Retain the returned cycle ID. Each role invocation reserves up to twelve requests before it starts, including failed attempts. These conservative allowances bound provider calls, not exact dollar cost. Limits persist in session metadata and cannot be raised by an advance.
- A clean review still needs actual permission-gated verification. `ready_for_human` means no substantiated findings and verification passed for that revision, not approval or permission to merge.
- Local fixes stop at `awaiting_revision`. Do not invent a commit or reuse the old review for dirty files. Commit only when separately authorized, then explicitly advance the same cycle on the new head. The comparison base remains pinned for that cycle.
- Do not retry an unchanged head. Repeated normalized findings, failed verification, declined or blocked outcomes, stale evidence, competing fixer locks, deadline expiry, and exhausted budgets stop work for human input. Preserve local changes on every stop.
- After interruption or runtime replacement, inspect saved status and the checkout. Do not silently resume an interrupted write operation or start another cycle to bypass its limits.
- This is not a PR watcher or daemon. It never pushes, replies on GitHub, approves, merges, or grants additional publishing authority.
