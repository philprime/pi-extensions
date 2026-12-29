---
name: fix-pr
description: Use when asked to "fix the PR", address its review feedback, or repair current-head CI failures. Make local fixes with a permission-gated fixer without performing an independent review.
---

# Fix PR

A review request does not authorize implementation. Fix the current PR once and report the result. Do not start a push-and-poll loop.

1. Identify the PR and confirm the local checkout matches its GitHub head. Read the PR description, reviews, discussion, and full thread replies before acting. From the target checkout, invoke the bundled read-only script directly by its absolute path as `<skill>/scripts/fetch-pr-feedback.sh --pr NUMBER`, then inspect `gh pr checks NUMBER --json name,bucket,state,description,workflow,link`. Pending checks can exit with status 8. Interpret the JSON instead of treating that as a command error.
2. Prioritize substantiated high- and medium-priority feedback, including bot findings. Consider later replies and distinguish the PR author's requests from context. Do not redo a fix because its thread is still open. Ask before addressing low-priority suggestions. If feedback needs a fix, do not diagnose CI failures on the revision that the fix will replace. Otherwise, check that each failing run matches the PR head and read the actionable job logs with `gh kit workflows logs --job JOB_ID`.
3. Give `fix_pr` the original request, a completed revision-pinned review payload containing the existing actionable findings, any current-head CI evidence, and the exact authorized verification command. For CI-only repairs, pass an empty findings array with the current base and head. Do not start an independent review just to populate the payload. Stop for stale evidence, a dirty checkout, or a competing fixer. The child can inspect and edit files and request the exact verification command through the parent's permission gate. It has no general shell or MCP access. Verification runs project code and is not sandboxed.
4. Report fixed, declined, or blocked outcomes and actual verification results. Escalate ambiguous feedback, repeated failures, and infrastructure problems. A new committed revision requires a fresh review if independent review is requested. Uncommitted fixes are not the old reviewed revision.
5. The fixer leaves changes local. Commit or push only when separately authorized. Do not change draft status, approve, or merge.

## GitHub replies and thread resolution

Get explicit confirmation immediately before posting replies or resolving threads. Reply only when useful. Resolve only threads the user explicitly asked to resolve. Batch authorized operations in one invocation of the bundled script. Use verified `PRRT_...` thread IDs and put each reply in a file. Never run reply wrappers concurrently.

```bash
<skill>/scripts/reply-to-feedback.sh --reply THREAD_ID BODY_FILE
<skill>/scripts/reply-to-feedback.sh --resolve THREAD_ID
```

Substitute the absolute skill directory for `<skill>`. If a wrapper fails, inspect stderr and stop rather than falling back to unrestricted GitHub API calls.
