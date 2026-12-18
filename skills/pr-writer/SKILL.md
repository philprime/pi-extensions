---
name: pr-writer
description: Draft reviewer-focused pull request wording, or create or update a PR when explicitly asked. Use the actual target branch and repository template.
---

# PR Writer

Prepare wording that matches the changes under review. Use authenticated `gh` for GitHub operations.

## Workflow

1. Identify the requested action:
   - **Draft wording:** Inspect the relevant changes and return the proposed text. Do not create a branch, commit, push, or update GitHub.
   - **Open a PR:** Follow the Git and authorization rules in `SYSTEM.md`. If the request requires a feature branch, use `create-branch`. Inspect the remote and uncommitted changes before committing or pushing the intended work. A request to open a PR does not authorize updating one already open.
   - **Update a PR:** Edit only the requested fields. A PR text update does not authorize local commits or pushes.

2. Inspect branch and PR state:

```bash
git branch --show-current
git status --short
gh pr view --json number,title,body,url,baseRefName,headRefName
```

Use the verified base of an existing PR, especially for stacked branches. For a new PR, use the user's requested base or check the remote default branch with `gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name'`. An authentication or network error is not proof that no PR exists.

3. Inspect the changes and repository PR template:

```bash
git log BASE..HEAD --oneline
git diff BASE...HEAD
```

Use the verified base ref for `BASE`. Compare draft wording with the actual change and any relevant discussion. For existing PR edits, keep current wording that still matches the changes and is outside the requested scope.

4. Write the title:

```text
<type>(<scope>): <Subject>
<type>: <Subject>
```

Allowed types: `feat`, `fix`, `ref`, `perf`, `docs`, `test`, `build`, `ci`, `chore`, `style`, `meta`, `license`, `revert`.

Rules:

- Describe the dominant change, not the latest commit.
- Use the narrowest accurate type and scope.
- Use imperative present tense.
- No trailing period.
- No LLM, agent, or tool attribution, automation labels, or work-in-progress tags.
- No vague titles like `update`, `cleanup`, `misc`, `fix stuff`, or `address feedback`.

5. Write the body:
   - Start with 1 to 3 short sentences describing changed behavior and why it matters.
   - Add 0 to 3 bold sections only for distinct reviewer-relevant context.
   - Use before/after fenced blocks only for changed contracts, payloads, output, permissions, config, or CLI behavior.
   - Include the rationale and essential reviewer context without assuming access to unpublished specs, local files, or prior conversations.
   - Follow the repository template and use its required headings and checklists. Check boxes only for work performed.
   - Include issue refs only when exact IDs or URLs appear in user input, branch name, commits, or verified tracker output.
   - Omit unknown issue refs; never write placeholders like `TODO`, `XXXXX`, or `<issue>`.

Do not include:

- file-by-file narration
- copied commit logs
- generic headings or test-plan checklists that the repository template does not require
- private data, personal data, support contents, secrets, or credentials
- agent, tool, or AI attribution

6. Publish only if requested. Write the body to a file and pass it with `--body-file`. New PRs are drafts unless the user asks otherwise:

```bash
gh pr create --draft --base BASE --title "<title>" --body-file BODY_FILE
```

For an authorized update, pass only the requested fields:

```bash
gh pr edit PR_NUMBER --body-file BODY_FILE
```

A commit or push alone does not authorize refreshing an open PR. If a material change makes the existing wording inaccurate, point out the drift without changing the PR unless asked. After publishing, verify the PR URL and the fields you changed.

## Examples

Simple:

```markdown
fix(api): Handle null response

Return a typed error when the upstream API returns null so callers can surface
a recoverable failure instead of crashing.

Fixes #1234
```

Contract change:

````markdown
feat(api): Return chunk-level run records

Run logs now write one versioned record per chunk. This lets consumers stream
partial progress while preserving final reconstruction.

**Record Shape**

Before, each line represented a full run:

```json
{ "run": "...", "findings": [] }
```

After, each line represents one chunk:

```json
{ "run": "...", "chunk": { "index": 1, "total": 4 }, "findings": [] }
```
````
