---
name: fix-pr
description: Drive the response to an existing PR review when asked to fix the PR, address feedback, or repair current-head CI. Gather evidence, apply and verify scoped fixes, and prepare useful replies. Does not independently review or automatically publish.
---

# Drive a PR review round

The driver proposes changes. When asked to fix them, pick up the review where it stands instead of asking the user to collect feedback or decide routine implementation details. Use `pr-writer` for an initial proposal. Independent review belongs to the reviewer.

1. Identify the PR and confirm the local checkout matches its GitHub head. Read the PR description, discussion, reviews, and full thread replies. From the target checkout invoke `<skill>/scripts/fetch-pr-feedback.sh --pr NUMBER` and `gh pr checks NUMBER --json name,bucket,state,description,workflow,link`. Use the feedback payload's base and head SHAs. Pending checks are not failures. If the branch changes, refresh the evidence before fixing.
2. Select substantiated feedback in the requested scope. Incorporate clarifications, defer optional suggestions when they are not needed, and ask only when the fix would change scope or needs a decision. A thread in `reported_fixed` has a reply citing a reachable commit and an unchanged commented path. Don't redo it just because it is open. If actionable feedback requires a new revision, don't chase CI failures on the revision it will replace. Otherwise, check the failing run's head and use `gh kit workflows logs --job JOB_ID` for actionable current-head failures.
3. Pass the original request, revision-pinned findings or CI evidence, and the exact verification command to `fix_pr`. Associate inline findings with their GitHub thread IDs using `replyThreads` entries `{index, threadId}`. For a CI-only fix, pass an empty findings array and current-head CI evidence. Verification uses the same permission gate and execution policy as other Bash calls. A blocked check is not a test failure and does not authorize an unsandboxed retry.
4. Review the fixer's outcomes and actual verification result. If interrupted, call `fix_pr` with `{action: "status"}` to recover the last report in this session. Compare its head and changed paths with the worktree before continuing. Preserve partial edits. Don't reset them to satisfy the clean-checkout gate or rerun a completed fix. For blocked or ambiguous findings state the specific decision or capability needed.
5. Report what changed, what was verified, and what remains. Keep implementation local unless commit and push are authorized. Do not start a push-and-poll loop or automatically approve, merge, or change draft status.

## Reply to the reviewer

Use `replyDrafts` to prepare concise explanations for fixed or declined findings. A draft reflects a local outcome, not a published revision. For a fixed item, verify the pushed commit and identify it in the reply, for example ``Fixed in `abc1234`.`` followed by what changed. Do not claim a blocked or unverified fix was completed.

Get explicit confirmation for the whole publication batch immediately before posting. Do not request separate approval per reply. Resolve only the threads the user explicitly asked to resolve. Use verified `PRRT_...` IDs, write each reply to a file, and invoke the bundled script once with all authorized operations:

```bash
<skill>/scripts/reply-to-feedback.sh --reply THREAD_ID BODY_FILE
<skill>/scripts/reply-to-feedback.sh --resolve THREAD_ID
```

Substitute the absolute skill directory for `<skill>`. Never run reply wrappers concurrently. If a wrapper fails, inspect stderr and stop rather than falling back to unrestricted GitHub API calls.
