---
name: develop-extension
description: Develop and test Pi coding-agent extensions in the @philprime/pi-extensions package, especially permission handling and extension tests.
---

# Develop Pi Extension

Follow the repository's `AGENTS.md` for regression tests, checks, and permission policy. Read the extension and its matching tests before editing.

Read [Pi's extension guide](https://raw.githubusercontent.com/earendil-works/pi/refs/heads/main/packages/coding-agent/docs/extensions.md) before using unfamiliar APIs. Check the installed package types for signatures and `package.json` for the supported Pi versions.

## Test through registration

1. Import the extension's default function and register it with a minimal fake `ExtensionAPI` that captures its handlers.
2. Run the handlers with realistic event and context data. Cover non-interactive print and JSON contexts when changing UI behavior.
3. Put user and project settings in temporary test directories. Assert observable results such as blocks, prompts, options, notifications, and persisted configuration.

For permission changes, read the matching tests in `tests/permissions.test.ts` before editing the scanner or rule evaluator. Use those tests to check user and nearest-ancestor project rules, direct and nested tool calls, and headless behavior. Inspect only relevant fields in live Pi settings if the task depends on them.
