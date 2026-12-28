---
name: fix-pr
description: Implement authorized PR feedback or current-head CI repairs without performing an independent review. Reuses the iterate-pr workflow and a fresh permission-gated fixer.
---

# Fix PR

A review request does not authorize implementation. Start only when the user requests fixes or grants a bounded repair loop.

1. Follow `iterate-pr` to identify the PR, read its description and all relevant feedback/replies, and inspect current checks. Preserve that workflow's prioritization and escalation rules. Use its existing fetch/log/reply wrappers rather than adding a second GitHub integration.
2. Pin independent findings and any supplied CI evidence to the current local and remote head. Do not repair a failure from a superseded revision. Stop for a dirty checkout or competing fixer rather than overwriting work or removing its lock.
3. Invoke `fix_pr` with the original request, a completed revision-pinned review, current-head CI evidence when available, and the exact authorized verification command. For CI-only repairs, use an empty findings array with the current base/head. The fresh child can inspect/edit files and request that exact verification through the parent's permission gate. It has no general shell or MCP tool. Verification runs project code and is not sandboxed.
4. Evaluate the fixed/declined/blocked outcomes. Validate findings instead of blindly applying them. Low-priority requests, ambiguous feedback, repeated failures, and infrastructure problems retain the `iterate-pr` escalation rules. Verification status comes from actual tool results and becomes invalid after further edits.
5. The fixer leaves changes local. Commit/push only when separately authorized. GitHub replies and thread resolution retain the explicit confirmations required by `iterate-pr`. Do not change draft status, approve, or merge as a repair side effect.
6. A new committed revision needs a fresh independent review. Uncommitted fixes are not the old reviewed revision, and a fixer's self-assessment does not replace review.
