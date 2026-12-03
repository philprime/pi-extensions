---
name: iterate-pr
description: Iterates on an existing pull request by fetching current feedback and CI status, fixing actionable feedback before investigating CI failures, and waiting only for CI. Use for review feedback, PR CI failures, green-check loops, or after pushing fixes.
---

# Iterate PR

Run from the target repository root with authenticated `gh` and `jq`. Use standard read-only `gh` commands directly and fixed-operation wrappers for GraphQL. Substitute the absolute skill directory for `<skill>` when invoking wrappers.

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

`gh pr checks` exits with status 8 while checks are pending and can exit nonzero for failures. Inspect its JSON output instead of treating those statuses as command errors.

3. Decide whether current feedback requires changes:
   - verify the root cause, search related code, and fix all instances of actionable high- and medium-priority issues
   - treat `review_bot: true` as actionable when the issue is real
   - explain false positives instead of changing code, and do not redo fixes just because their threads remain open
   - judge each `self_authored: true` item because PR-author comments can be either change requests or reviewer context
   - ask the user before addressing low-priority suggestions

If you make feedback fixes, go straight to step 5. Do not open failed logs or investigate CI failures for the revision you are about to replace.

4. If feedback does not require changes, investigate and fix actionable failed checks. Use the check link or list recent runs for the PR branch, and inspect logs for the current PR head:

```bash
gh run list --branch HEAD_REF --limit 20 --json databaseId,name,status,conclusion,headSha,url
gh run view RUN_ID --log-failed
```

State the cause before editing, fix it, and add focused tests when needed.

5. Verify locally, then commit and push authorized fixes. Return to step 2 for the new revision. Discard CI failures from the previous revision.

6. If neither feedback nor failures require changes, handle the current CI state:
   - While actionable checks are pending, poll only CI every 30 seconds. When an actionable check fails or none remain pending, return to step 2 for a fresh snapshot.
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
