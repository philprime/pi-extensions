import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type {
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { afterEach, test, vi } from "vitest";

async function setup() {
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	assert.ok(
		manifest.pi.extensions.includes("./extensions/sleep.ts"),
		"The package must load the sleep extension",
	);
	vi.useFakeTimers();
	const { default: extension } = await import("../extensions/sleep.ts");
	let tool: ToolDefinition | undefined;
	extension({
		registerTool(definition: ToolDefinition) {
			tool = definition;
		},
	} as ExtensionAPI);
	assert.equal(tool?.name, "sleep");
	return tool;
}

const ctx = { hasUI: false } as ExtensionToolContext;

afterEach(() => {
	vi.useRealTimers();
});

test("waits for the requested duration with live countdown updates", async () => {
	const tool = await setup();
	const updates: string[] = [];
	let settled = false;
	const pending = tool.execute(
		"sleep-1",
		{ seconds: 3, reason: "Waiting for CI" },
		undefined,
		(update) => updates.push(JSON.stringify(update.content)),
		ctx,
	);
	void pending.then(() => {
		settled = true;
	});
	assert.match(updates[0], /Waiting for CI/);
	assert.match(updates[0], /00:03 remaining/);
	await vi.advanceTimersByTimeAsync(1000);
	assert.equal(settled, false);
	assert.match(updates.at(-1) ?? "", /00:01 \/ 00:03/);
	assert.match(updates.at(-1) ?? "", /00:02 remaining/);
	await vi.advanceTimersByTimeAsync(2000);
	const result = await pending;
	assert.deepEqual(result.structuredContent, {
		status: "completed",
		seconds: 3,
		elapsedSeconds: 3,
		remainingSeconds: 0,
	});
	assert.equal(vi.getTimerCount(), 0);
	assert.ok(tool.outputSchema);
	Value.Assert(tool.outputSchema, result.structuredContent);
});

test("supports fractional durations without waiting for a full progress tick", async () => {
	const tool = await setup();
	const pending = tool.execute(
		"sleep-1",
		{ seconds: 0.25 },
		undefined,
		undefined,
		ctx,
	);
	await vi.advanceTimersByTimeAsync(250);
	assert.deepEqual((await pending).structuredContent, {
		status: "completed",
		seconds: 0.25,
		elapsedSeconds: 0.25,
		remainingSeconds: 0,
	});
	assert.equal(vi.getTimerCount(), 0);
});

test("cancellation ends the wait immediately and stops progress updates", async () => {
	const tool = await setup();
	const controller = new AbortController();
	const updates: unknown[] = [];
	const pending = tool.execute(
		"sleep-1",
		{ seconds: 900 },
		controller.signal,
		(update) => updates.push(update),
		ctx,
	);
	await vi.advanceTimersByTimeAsync(1500);
	controller.abort();
	const result = await pending;
	assert.deepEqual(result.structuredContent, {
		status: "cancelled",
		seconds: 900,
		elapsedSeconds: 1.5,
		remainingSeconds: 898.5,
	});
	assert.match(JSON.stringify(result.content), /cancelled/i);
	assert.equal(vi.getTimerCount(), 0);
	const count = updates.length;
	await vi.advanceTimersByTimeAsync(900_000);
	assert.equal(updates.length, count);
});

test("an already cancelled call does not start timers or emit progress", async () => {
	const tool = await setup();
	const controller = new AbortController();
	controller.abort();
	const updates: unknown[] = [];
	const result = await tool.execute(
		"sleep-1",
		{ seconds: 900 },
		controller.signal,
		(update) => updates.push(update),
		ctx,
	);
	assert.deepEqual(result.structuredContent, {
		status: "cancelled",
		seconds: 900,
		elapsedSeconds: 0,
		remainingSeconds: 900,
	});
	assert.deepEqual(updates, []);
	assert.equal(vi.getTimerCount(), 0);
});

test("cancellation during the initial progress update does not start timers", async () => {
	const tool = await setup();
	const controller = new AbortController();
	const result = await tool.execute(
		"sleep-1",
		{ seconds: 900 },
		controller.signal,
		() => controller.abort(),
		ctx,
	);
	assert.deepEqual(result.structuredContent, {
		status: "cancelled",
		seconds: 900,
		elapsedSeconds: 0,
		remainingSeconds: 900,
	});
	assert.equal(vi.getTimerCount(), 0);
});

test("rejects invalid durations before scheduling a wait", async () => {
	const tool = await setup();
	for (const seconds of [0, -1, NaN, Infinity, 2_147_483.648, "900"]) {
		assert.throws(() => Value.Assert(tool.parameters, { seconds }));
	}
	Value.Assert(tool.parameters, { seconds: 0.25 });
	Value.Assert(tool.parameters, { seconds: 2_147_483.647 });
});

test("formats long waits without wrapping minutes at an hour", async () => {
	const tool = await setup();
	const controller = new AbortController();
	const updates: string[] = [];
	const pending = tool.execute(
		"sleep-1",
		{ seconds: 3661 },
		controller.signal,
		(update) => updates.push(JSON.stringify(update.content)),
		ctx,
	);
	assert.match(updates[0], /61:01 remaining/);
	controller.abort();
	await pending;
});
