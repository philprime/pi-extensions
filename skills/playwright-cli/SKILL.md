---
name: playwright-cli
description: Use Playwright CLI to inspect rendered pages, interact with browsers, and work with Playwright tests.
---

# Browser Automation with playwright-cli

## Inspect and interact

```bash
playwright-cli open
playwright-cli goto https://playwright.dev
playwright-cli snapshot
playwright-cli click e15
playwright-cli close
```

- Start with a snapshot and use its element refs. Refresh the snapshot after navigation or significant page changes. Prefer refs, locators, and built-in commands over running arbitrary browser code.
- Use an isolated browser session by default. Attach to an existing browser or load persistent authentication only when the task calls for it. Treat screenshots, traces, cookies, and stored browser state as potentially sensitive.
- Use screenshots when the visual layout matters. For structured output, use `--json`. Use `--raw` when you only need the command result for a pipeline.
- Inspect pages without submitting forms, uploading files, clearing stored data, or making external changes unless the action is authorized.

For interactive UI review or user annotations, use `playwright-cli show --annotate`. It returns an annotated screenshot, a snapshot of the marked region, and the user's notes.

## CLI availability

Use the installed `playwright-cli` and check its help for version-specific behavior. If it is unavailable, check for a local CLI without installing anything:

```bash
npx --no-install playwright cli --help
```

Use that local command only if it exists. Otherwise, report the missing CLI and install `@playwright/cli` only when authorized.

## References

- **Command catalog and examples** [references/commands.md](references/commands.md)

- **Running and Debugging Playwright tests** [references/playwright-tests.md](references/playwright-tests.md)
- **Request mocking** [references/request-mocking.md](references/request-mocking.md)
- **Running Playwright code** [references/running-code.md](references/running-code.md)
- **Browser session management** [references/session-management.md](references/session-management.md)
- **Storage state (cookies, localStorage)** [references/storage-state.md](references/storage-state.md)
- **Test generation (plan / generate / heal)** [references/test-generation.md](references/test-generation.md)
- **Tracing** [references/tracing.md](references/tracing.md)
- **Video recording** [references/video-recording.md](references/video-recording.md)
- **Inspecting element attributes** [references/element-attributes.md](references/element-attributes.md)
