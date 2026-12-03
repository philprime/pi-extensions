# Iterate PR Specification

## Intent

The `iterate-pr` skill drives a pull request through actionable review feedback first, then actionable CI failures, until the work is locally fixed, pushed, and rechecked.

Its purpose is feedback and CI iteration, not merge readiness. Each iteration fetches current feedback, then CI status. If feedback fixes require a push, the skill investigates failures only on the next revision.

## Scope

In scope:

- Identifying the PR for the current branch.
- Fetching and categorizing PR review feedback.
- Fixing high and medium priority review feedback.
- Replying to addressed review threads after confirmation and resolving only threads the user explicitly asks to resolve.
- Asking the user which low priority suggestions to address.
- Fetching CI check status each iteration and inspecting failed logs only when feedback does not require a push.
- Fixing CI failures with local verification before pushing.
- Monitoring only actionable CI checks while they are pending.
- Fetching fresh feedback and CI status after each push and when CI passes, fails, or reaches a non-actionable stop state.
- Reporting draft/no-checks and human review/approval gates without polling forever.

Out of scope:

- Polling or waiting for new review feedback.
- Waiting for or requesting human approval.
- Marking draft PRs ready for review unless the user explicitly asks.
- Merging PRs.
- Rebasing branches without user direction.
- Treating Codecov, Dependabot, or other informational comments as review feedback.

## Users And Trigger Context

- Primary users: engineers and coding agents iterating on existing pull requests.
- Common user requests: fix CI on this PR, iterate on this PR until checks pass, address PR feedback, keep pushing fixes until green.
- Should not trigger for: creating a PR, writing commits without a PR, reviewing unrelated code, or monitoring merge approval state only.

## Runtime Contract

- Required first actions: resolve the current PR, read `isDraft` and `reviewDecision`, fetch current review feedback, and fetch current CI state before editing.
- Required outputs: concise progress updates, commits and pushes when fixes are made, and a final state that distinguishes passing CI from non-actionable review/draft/approval gates.
- Non-negotiable constraints: fix available actionable feedback first, skip CI failure investigation when feedback fixes will replace the current revision, investigate current-head failures before making CI fixes, verify locally before pushing, do not push known-broken fixes, fetch fresh status after each push, poll CI only while actionable checks are pending, and do not wait on human gates or draft PRs with no checks.
- Permission boundary: use direct `gh pr` and `gh run` commands for their read-only operations. Put every required GraphQL operation behind a fixed-purpose wrapper so allow-listing a workflow never requires allow-listing generic `gh api` access.
- External writes: require explicit confirmation before invoking the review-thread wrapper. Reply and resolution permissions are separate; permission to reply never authorizes resolution. The wrapper must submit a review GitHub leaves pending, resolve only threads the user explicitly asks to resolve, and report the final state of each operation.
- Expected bundled files loaded at runtime: `SKILL.md` and, when needed, fixed-operation shell wrappers under `scripts/`.

## Source And Evidence Model

Authoritative sources:

- GitHub CLI PR and checks output.
- Priority markers in review comments, including high/medium/low prefixes.
- Repository-level agent instructions.
- Bundled shell-wrapper behavior documented in `SKILL.md`.

Useful improvement sources:

- positive examples: PRs where CI failures were fixed and checks passed after the loop.
- negative examples: PRs where the agent waited on draft status, required review, or approval gates.
- issue or PR feedback: reviewer comments about missing fixes, false positives, or feedback categorization.
- validation results: structural skill validation and script syntax checks.

Data that must not be stored:

- secrets
- customer data
- private URLs or identifiers not needed for reproduction
- full CI logs when small failure snippets are enough

## Reference Architecture

- `SKILL.md` contains the runtime workflow, script contracts, feedback handling rules, CI loop, and exit conditions.
- `SPEC.md` contains this maintenance contract.
- `references/` contains no files currently; add focused troubleshooting or evidence references only if runtime guidance becomes noisy.
- `references/evidence/` contains no files currently; use it for durable positive or negative PR-loop examples if regressions recur.
- `scripts/fetch-pr-feedback.sh` contains the fixed read-only GraphQL query and feedback categorization.
- `scripts/reply-to-feedback.sh` contains fixed review-thread reply and resolution mutations and submits the associated review when GitHub leaves it pending.
- `tests/iterate-pr.test.sh` validates wrapper contracts with a stubbed `gh` executable.
- `assets/` contains no files currently.

## Validation

- Validation: run `npm run test:skills` for wrapper contract tests and `npm run check` for the full suite.
- Holdout examples: a PR with feedback requiring changes and a failed check skips failed logs until after the push. A PR with failed CI but no actionable feedback investigates current-head logs. A PR with actionable pending CI polls only check status and fetches feedback again when CI stops waiting. A draft with no checks or a PR with only a review gate stops without waiting.
- Wrapper contracts: wrappers expose only their documented GraphQL operations, review-thread replies end in a non-pending review state, and requested resolutions return `isResolved: true`.

## Known Limitations

- PR-author comments are surfaced (tagged `self_authored: true`), not skipped. The script cannot reliably distinguish an author's change request from context written for reviewers, so it includes both and the invoking agent judges actionability per comment.
- Human-gate detection depends on check names, states, and descriptions exposed by GitHub or CI integrations.
- Some repositories may intentionally model deployment or approval workflows as status checks; this skill reports those as blocked/non-actionable unless the user asks to manage that gate.
- Feedback posted while CI is pending is picked up on the next iteration, not during the CI wait.
- The feedback query requests the first 100 reviews, review threads, comments per thread, and conversation comments. Larger PRs require pagination support.
- The shell wrappers use GitHub CLI and `jq` output and can drift if GitHub changes its GraphQL schema or `gh pr checks` changes its JSON schema.

## Maintenance Notes

- Update `SKILL.md` when the runtime loop, wrapper contracts, feedback policy, CI wait behavior, or exit conditions change.
- Update `SPEC.md` when the skill's scope, permission boundary, validation expectations, or non-actionable gate policy changes.
- Keep GraphQL queries and mutations inside fixed-purpose wrappers. Do not add a generic API passthrough.
- Add focused reference files only when repeated troubleshooting guidance would make `SKILL.md` hard to scan.
