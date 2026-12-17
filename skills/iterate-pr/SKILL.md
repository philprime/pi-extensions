---
name: iterate-pr
description: Iterate on an existing pull request when asked to address review feedback, fix CI failures, or run a green-check loop. Prioritize actionable feedback and wait only for CI when an iteration loop is requested.
---

# Iterate PR

Run from the target repository root with authenticated `gh` and `jq`. A request to inspect feedback or CI does not authorize edits, commits, pushes, or waiting for CI. A push alone does not start a new iteration. Use `gh-kit` for direct review comment inspection and CI job logs. Use the fixed GraphQL wrappers for the combined feedback snapshot, thread metadata, and authorized replies. Invoke the bundled fetch script directly by its absolute path, not through `bash` or a copy in the working tree. Substitute the absolute skill directory for `<skill>` when invoking wrappers.

## Workflow

1. Identify the PR:

```bash
gh pr view --json number,url,headRefName,isDraft,reviewDecision
```

Stop if no PR exists or the branch needs a rebase. Leave draft status unchanged unless asked.

2. Start each iteration by fetching current PR feedback, then current CI check status, including failures:

```bash
<skill>/scripts/fetch-pr-feedback.sh [--pr NUMBER]
gh pr checks NUMBER --json name,bucket,state,description,workflow,link
```

Read the PR description, review summaries, discussion comments, and full thread replies in the snapshot before acting. Priority buckets classify the opening comments. Use later replies and clarifications to decide what is still actionable.

`gh pr checks` exits with status 8 while checks are pending and can exit nonzero for failures. Inspect its JSON output instead of treating those statuses as command errors.

3. Decide whether current feedback requires changes:
   - verify the root cause, search related code, and fix all instances of actionable high- and medium-priority issues
   - treat `review_bot: true` as actionable when the issue is real
   - explain false positives instead of changing code, and do not redo fixes just because their threads remain open
   - judge each `self_authored: true` item because PR-author comments can be either change requests or reviewer context
   - ask the user before addressing low-priority suggestions

If you make feedback fixes, go straight to step 5. Do not open failed logs or investigate CI failures for the revision you are about to replace.

4. If feedback does not require changes, investigate actionable failed checks. Resolve the job ID from the check link or via `gh run view RUN_ID --json jobs,headSha`. Verify that the run matches the current PR head, then use `gh kit workflows logs --job JOB_ID`. State the cause before making an authorized edit and add focused tests when needed.

5. Verify locally and commit or push only within the requested scope. If a pushed revision is part of the requested loop, return to step 2 and discard CI failures from the previous revision. If publishing is outside scope, report the local result and stop.

6. If neither feedback nor failures require changes, handle the current CI state:
   - Poll pending actionable checks every 30 seconds only when the user requested a CI wait or iteration loop. When an actionable check fails or none remain pending, return to step 2 for a fresh snapshot. Otherwise, report pending checks without waiting.
   - Report success when actionable checks pass and no actionable feedback remains. Do not wait for new feedback or informational bots. Report human gates (review, approval, or draft readiness) rather than waiting on them. If no checks are registered, report that and note whether the PR is a draft.

## Review replies and resolution

Reply only when useful, using the feedback item's GraphQL `thread_id` (`PRRT_...`). Put each reply in a file and batch authorized operations in one call. Get explicit confirmation immediately before invoking the wrapper, and add `--resolve` only for threads the user explicitly asked to resolve. Never run reply wrappers concurrently.

```bash
<skill>/scripts/reply-to-feedback.sh \
  --reply THREAD_ID BODY_FILE \
  --resolve THREAD_ID \
  --reply ANOTHER_THREAD_ID ANOTHER_BODY_FILE
```

## Escalation

Ask the user about unclear feedback, the same failure twice, or infrastructure issues. If a wrapper fails, inspect stderr and stop rather than falling back to unrestricted `gh api`.
