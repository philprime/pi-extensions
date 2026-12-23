import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type {
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { test } from "vitest";

async function setup({
	hasUI = true,
	select,
	input,
}: {
	hasUI?: boolean;
	select?: ExtensionToolContext["ui"]["select"];
	input?: ExtensionToolContext["ui"]["input"];
}) {
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	assert.ok(
		manifest.pi.extensions.includes("./extensions/ask-user.ts"),
		"The package must load the ask_user extension",
	);
	const { default: extension } = await import("../extensions/ask-user.ts");
	let tool: ToolDefinition | undefined;
	extension({
		registerTool(definition: ToolDefinition) {
			tool = definition;
		},
	} as ExtensionAPI);
	assert.equal(tool?.name, "ask_user");
	assert.equal(tool.exposure, "model-only");
	const registered = tool;
	const ctx = {
		hasUI,
		ui: { select, input },
	} as unknown as ExtensionToolContext;
	return (signal?: AbortSignal) =>
		registered.execute(
			"question-1",
			{ question: "Which format?", choices: ["JSON", "Markdown"] },
			signal,
			undefined,
			ctx,
		);
}

test("returns the selected answer to the agent", async () => {
	const ask = await setup({
		select: async (title, items) => {
			assert.equal(title, "Which format?");
			assert.deepEqual(items.slice(0, 2), ["JSON", "Markdown"]);
			return items[1];
		},
	});
	assert.deepEqual((await ask()).structuredContent, {
		status: "answered",
		answer: "Markdown",
	});
});

test("lets the user supply an answer outside the choices", async () => {
	const ask = await setup({
		select: async (_title, items) =>
			items.find((item) => item.startsWith("Other")),
		input: async () => "Plain text",
	});
	assert.deepEqual((await ask()).structuredContent, {
		status: "answered",
		answer: "Plain text",
	});
});

test("returns cancellation without guessing an answer", async () => {
	const ask = await setup({ select: async () => undefined });
	assert.deepEqual((await ask()).structuredContent, { status: "cancelled" });
});

test("falls back to chat without using UI in headless mode", async () => {
	const ask = await setup({ hasUI: false });
	const result = await ask();
	assert.deepEqual(result.structuredContent, { status: "unavailable" });
	assert.match(JSON.stringify(result.content), /ask.*in chat/i);
});

test("aborting the turn dismisses the picker", async () => {
	const controller = new AbortController();
	const ask = await setup({
		select: async (_title, _items, options) => {
			assert.equal(options?.signal, controller.signal);
			controller.abort();
			return undefined;
		},
	});
	assert.deepEqual((await ask(controller.signal)).structuredContent, {
		status: "cancelled",
	});
});
