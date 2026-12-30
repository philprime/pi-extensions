---
name: review-pr
description: Review a pinned PR revision as the driver's independent counterpart, propose concrete changes, and publish confirmed inline feedback. For a local revision, report findings in chat.
---

# Review PR

The driver implements. The reviewer independently assesses each revision, proposes concrete changes, and returns feedback to the driver. Stay in the review role throughout the discussion. Agreement with a finding (for example, “yes, we want CI”), a product clarification, new review comments, or a request for next steps does not authorize implementation. Update the finding or recommendation instead. Switch to the separate fixer workflow only on an explicit implementation request. Do not commit, push, or resolve threads as part of review.

## Assess and hand off

1. Read the PR description, relevant threads and replies, and later clarifications with `gh` and `gh-kit`. Identify its current head and intended comparison base. Fetch revisions in the parent only when needed and authorized. Use the merge base against the target branch.
2. Give `review_pr` the original request, consequential clarifications, and pinned base/head commits. Do not pass an expected verdict. On a new head, pass `previous: { head, threads }` when previously published findings are available. Each thread has an `id` (use a stable comment URL or ID) and a `problem` describing the current concern. Use the revision the driver followed up on as `previous.head`. The child only reads committed revisions and produces structured feedback. It cannot edit, run project tests, access MCP tools, or publish.
3. Report evidence, severity, a file/line, and a proposed change for each finding. Keep the resolved base/head SHAs with the report. On follow-up, separate addressed and still-open threads from new findings. Do not file an existing finding as a new inline comment. Report observed CI status for the exact reviewed head separately from findings. An empty findings array does not establish that checks ran or that the PR is ready to merge.
4. For local or chat-only review, stop at the handoff. For a GitHub review, prepare and preview one comment-only submission as below.

## Publish one GitHub review

1. Confirm GitHub still names the reviewed head. Save the complete structured `review_pr` result to a private temporary `REVIEW_JSON` file. Save the PR's file patches to `FILE_PAGES_JSON` with `gh api --paginate --slurp 'repos/OWNER/REPO/pulls/NUMBER/files?per_page=100'`. Recheck the PR head after reading the patches. Discard these patches if the head changed and start a fresh review.
2. Run `node <skill>/scripts/prepare-review.mjs REVIEW_JSON FILE_PAGES_JSON` and save stdout to `DRAFT_JSON`. Preview the resulting draft. The helper is offline: it anchors new findings in the GitHub patches where possible, puts remaining findings and follow-up status in the review body, and does not publish or resolve anything.
3. Get explicit confirmation to publish the previewed review. Recheck the current GitHub head immediately before submitting. If it changed, stop and review the new head. Submit once with `gh api --method POST repos/OWNER/REPO/pulls/NUMBER/reviews --input DRAFT_JSON` and report the returned link. The draft uses `COMMENT`, never `APPROVE` or `REQUEST_CHANGES`.
