import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import scoutExtension from "../extensions/scout.ts";

type Model = NonNullable<ExtensionToolContext["model"]>;
type StreamFn = ExtensionToolContext["modelRegistry"]["streamSimple"];
type Stream = ReturnType<StreamFn>;
type Assistant = Awaited<ReturnType<Stream["result"]>>;

const model: Model = {
	id: "test-model",
	name: "Test model",
	type: "chat",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_000,
	maxTokens: 4_000,
};

const usage: Assistant["usage"] = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function response(
	content: Assistant["content"],
	stopReason: "stop" | "toolUse" | "aborted" = "stop",
	wait?: Promise<void>,
): Stream {
	const message: Assistant = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason,
		timestamp: Date.now(),
	};
	return {
		async *[Symbol.asyncIterator]() {
			await wait;
			if (stopReason === "aborted") {
				yield { type: "error", reason: stopReason, error: message };
				return;
			}
			yield {
				type: "start",
				partial: { ...message, content: [], stopReason: "pending" },
			};
			yield { type: "done", reason: stopReason, message };
		},
		async result() {
			return message;
		},
	} as unknown as Stream;
}

type ToolCall = Extract<Assistant["content"][number], { type: "toolCall" }>;

function toolCall(
	name: string,
	args: ToolCall["arguments"],
	id = name,
): ToolCall {
	return { type: "toolCall", id, name, arguments: args } as const;
}

let cwd: string;
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "pi-scout-test-"));
	await mkdir(join(cwd, "src"));
	await writeFile(
		join(cwd, "src", "entry.ts"),
		"// first line\nexport const answer = 42;\n",
	);
	await writeFile(join(cwd, "outside.ts"), "private example\n");
	await symlink("../outside.ts", join(cwd, "src", "link.ts"));
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});

function setup(stream: StreamFn) {
	let tool: ToolDefinition | undefined;
	let shutdown: (() => void | Promise<void>) | undefined;
	scoutExtension({
		registerTool(definition: ToolDefinition) {
			tool = definition;
		},
		on(name: string, handler: () => void | Promise<void>) {
			if (name === "session_shutdown") shutdown = handler;
		},
	} as ExtensionAPI);
	assert.equal(tool?.name, "scout");
	const streamSimple = vi.fn(stream);
	const ctx = {
		cwd,
		model,
		modelRegistry: { streamSimple },
		getSystemPrompt: () => "Parent system prompt must not be inherited",
	} as unknown as ExtensionToolContext;
	const registered = tool;
	const call = (params: Record<string, unknown>, signal?: AbortSignal) =>
		registered.execute("scout-1", params, signal, undefined, ctx);
	const question = "Where is the entry point?";
	return {
		streamSimple,
		call,
		ask: (scope = "src", signal?: AbortSignal, timeoutSeconds?: number) =>
			call({ question, scope, timeoutSeconds }, signal),
		async start(signal?: AbortSignal) {
			const result = await call(
				{ action: "start", question, scope: "src" },
				signal,
			);
			const data = result.structuredContent;
			assert.ok(data && typeof data === "object" && "jobId" in data);
			assert.equal(typeof data.jobId, "string");
			assert.equal(data.status, "running");
			return data.jobId as string;
		},
		shutdown: () => shutdown?.(),
	};
}

test("scout starts a fresh child with only inspection tools and returns its brief", async () => {
	const { ask, streamSimple } = setup((selected, context) => {
		assert.equal(selected, model);
		if (context.messages.length === 2) {
			const [system, user] = context.messages;
			assert.equal(system.role, "system");
			assert.equal(user.role, "user");
			assert.deepEqual(system.toolsAdded?.map((t) => t.name).sort(), [
				"list",
				"read",
				"search",
			]);
			assert.doesNotMatch(JSON.stringify(system), /Parent system prompt/);
			assert.match(JSON.stringify(user), /Where is the entry point\?/);
			return response(
				[
					toolCall("list", {}),
					toolCall("search", { query: "const answer" }),
					toolCall("read", { path: "src/entry.ts", offset: 2, limit: 1 }),
				],
				"toolUse",
			);
		}
		const results = context.messages.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 3);
		assert.match(JSON.stringify(results[0].content), /entry\.ts/);
		assert.match(JSON.stringify(results[1].content), /src[/\\]entry\.ts:2:/);
		assert.match(
			JSON.stringify(results[2].content),
			/2: export const answer = 42;/,
		);
		return response([
			{ type: "text", text: "Finding: src/entry.ts:2 defines answer." },
		]);
	});

	const result = await ask();
	assert.equal(streamSimple.mock.calls.length, 2);
	assert.match(
		JSON.stringify(result?.content),
		/src\/entry\.ts:2 defines answer/,
	);
	assert.equal(result?.usage?.totalTokens, 30);
});

async function inspect(calls: ToolCall[], scope = "src") {
	const { ask, streamSimple } = setup((_selected, context) =>
		context.messages.length === 2
			? response(calls, "toolUse")
			: response([{ type: "text", text: "Scout finished." }]),
	);
	await ask(scope);
	return streamSimple.mock.calls[1][1].messages.filter(
		(message) => message.role === "toolResult",
	);
}

test("search citations and directory entries can be reused within a nested scope", async () => {
	await mkdir(join(cwd, "src", "src"));
	await writeFile(join(cwd, "src", "src", "entry.ts"), "wrong file\n");
	const [listing, search, read] = await inspect([
		toolCall("list", { path: "src" }),
		toolCall("search", { path: "src/entry.ts", query: "const answer" }),
		toolCall("read", { path: "src/entry.ts" }),
	]);
	assert.match(JSON.stringify(listing.content), /src[/\\]entry\.ts/);
	assert.match(JSON.stringify(search.content), /src[/\\]entry\.ts:2:/);
	assert.match(JSON.stringify(read.content), /2: export const answer = 42;/);
});

test("scope escape is blocked for read, search, and list", async () => {
	const { ask } = setup((_selected, context) => {
		if (context.messages.length === 2) {
			return response(
				[
					toolCall("read", { path: "src/../outside.ts" }, "parent"),
					toolCall("read", { path: "src/link.ts" }, "symlink"),
					toolCall("read", { path: join(cwd, "outside.ts") }, "absolute"),
					toolCall("search", { path: "src/link.ts", query: "private example" }),
					toolCall("list", { path: "src/.." }),
					toolCall("search", { query: "private example" }, "recursive"),
				],
				"toolUse",
			);
		}
		const results = context.messages.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 6);
		for (const result of results.slice(0, 5)) {
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result.content), /outside.*scope/i);
			assert.doesNotMatch(JSON.stringify(result.content), /private example/);
		}
		assert.equal(results[5].isError, false);
		assert.match(JSON.stringify(results[5].content), /No matches found/);
		return response([
			{ type: "text", text: "No files outside scope inspected." },
		]);
	});

	assert.equal((await ask())?.isError, undefined);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"search preserves matching lines and flags incomplete results when a file is unreadable",
	async () => {
		await writeFile(join(cwd, "src", "unreadable.ts"), "not readable\n", {
			mode: 0o000,
		});
		const [search, empty] = await inspect([
			toolCall("search", { query: "const answer" }),
			toolCall("search", { query: "missing" }, "empty"),
		]);
		const text = JSON.stringify(search.content);
		assert.equal(search.isError, false, text);
		assert.match(text, /src[/\\]entry\.ts:2:/);
		assert.match(text, /search incomplete/i);
		assert.equal(empty.isError, false);
		assert.match(JSON.stringify(empty.content), /search incomplete/i);
		assert.doesNotMatch(JSON.stringify(empty.content), /no matches found/i);
	},
);

test("recursive search skips hidden files and treats the query as literal text", async () => {
	await writeFile(join(cwd, "src", ".env"), "answer.*hidden\n");
	const [search] = await inspect([toolCall("search", { query: "answer.*" })]);
	assert.match(JSON.stringify(search.content), /No matches found/);
});

test("search cannot switch scope when Pi normalizes Unicode spaces", async () => {
	const scope = "my\u00a0src";
	await mkdir(join(cwd, scope));
	await mkdir(join(cwd, "my src"));
	await writeFile(join(cwd, "my src", "other.ts"), "private example\n");
	const [search] = await inspect(
		[toolCall("search", { query: "private" })],
		scope,
	);
	assert.doesNotMatch(JSON.stringify(search.content), /private example/);
});

test("a broad search preserves bounded, marked results", async () => {
	const lines = `match ${"x".repeat(260)}\n`.repeat(20);
	for (let i = 0; i < 30; i++) {
		await writeFile(join(cwd, "src", `${i}.ts`), lines);
	}
	const [search] = await inspect([toolCall("search", { query: "match" })]);
	assert.equal(search.isError, false);
	const text = JSON.stringify(search.content);
	assert.match(text, /\.ts:\d+:\s*match /);
	assert.match(text, /truncated/i);
	assert.ok(text.length < 13_000);
});

test("scout reports provider errors without returning a brief", async () => {
	const { ask } = setup(() => {
		throw new Error("Provider rate limit exceeded");
	});
	await assert.rejects(async () => ask(), /Provider rate limit exceeded/);
});

test("scope must resolve to a directory inside the workspace before any model call", async () => {
	await symlink("..", join(cwd, "escape"));
	const { ask, streamSimple } = setup(() => response([]));
	await assert.rejects(async () => ask(".."), /outside.*workspace/i);
	await assert.rejects(async () => ask("escape"), /outside.*workspace/i);
	await assert.rejects(async () => ask("outside.ts"), /directory/i);
	assert.equal(streamSimple.mock.calls.length, 0);
});

test("cancellation reaches the child model and does not return a partial brief", async () => {
	const controller = new AbortController();
	let markStarted = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const { ask } = setup((_selected, _context, options) => {
		const signal = options?.signal;
		assert.ok(signal);
		const wait = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		markStarted();
		return response([{ type: "text", text: "incomplete" }], "aborted", wait);
	});
	const pending = ask("src", controller.signal);
	await started;
	controller.abort();
	await assert.rejects(async () => pending, /cancelled/i);
});

test("cancellation does not wait for an unresponsive provider", async () => {
	const controller = new AbortController();
	let providerFinished = false;
	const { ask } = setup(() => {
		controller.abort();
		const wait = new Promise<void>((resolve) =>
			setImmediate(() => {
				providerFinished = true;
				resolve();
			}),
		);
		return response([], "aborted", wait);
	});
	await assert.rejects(async () => ask("src", controller.signal), /cancelled/i);
	assert.equal(providerFinished, false);
});

test("background scouting returns before the brief and reports usage once when collected", async () => {
	let finish = () => {};
	const providerWait = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const scout = setup(() =>
		response(
			[{ type: "text", text: "Found src/entry.ts:2." }],
			"stop",
			providerWait,
		),
	);
	const turn = new AbortController();
	const jobId = await scout.start(turn.signal);
	turn.abort();
	try {
		const status = await scout.call({ action: "status", jobId });
		assert.deepEqual(status.structuredContent, { jobId, status: "running" });
		const waiting = new AbortController();
		const wait = scout.call({ action: "wait", jobId }, waiting.signal);
		waiting.abort();
		await assert.rejects(wait, /cancelled/i);
	} finally {
		finish();
	}
	const result = await scout.call({ action: "wait", jobId });
	assert.deepEqual(result.structuredContent, {
		jobId,
		status: "completed",
		brief: "Found src/entry.ts:2.",
	});
	assert.equal(result.usage?.totalTokens, 15);
	const again = await scout.call({ action: "wait", jobId });
	assert.deepEqual(again.structuredContent, result.structuredContent);
	assert.equal(again.usage, undefined);
});

test("cancelling a scout aborts the child and never returns a partial brief", async () => {
	let running = () => {};
	const started = new Promise<void>((resolve) => {
		running = resolve;
	});
	let providerSignal: AbortSignal | undefined;
	const scout = setup((_selected, _context, options) => {
		const signal = options?.signal;
		assert.ok(signal);
		providerSignal = signal;
		const wait = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		running();
		return response([{ type: "text", text: "partial" }], "aborted", wait);
	});
	const jobId = await scout.start();
	await started;
	await scout.call({ action: "cancel", jobId });
	const result = await scout.call({ action: "wait", jobId });
	assert.deepEqual(result.structuredContent, { jobId, status: "cancelled" });
	assert.equal(providerSignal?.aborted, true);
});

test("session shutdown aborts background scouts and invalidates their IDs", async () => {
	let running = () => {};
	const started = new Promise<void>((resolve) => {
		running = resolve;
	});
	let providerSignal: AbortSignal | undefined;
	const scout = setup((_selected, _context, options) => {
		const signal = options?.signal;
		assert.ok(signal);
		providerSignal = signal;
		const wait = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		running();
		return response([], "aborted", wait);
	});
	const jobId = await scout.start();
	await started;
	await scout.shutdown();
	assert.equal(providerSignal?.aborted, true);
	await assert.rejects(
		scout.call({ action: "status", jobId }),
		/unknown scout/i,
	);
});

test("the time limit stops the child model", async () => {
	const { ask } = setup((_selected, _context, options) => {
		const signal = options?.signal;
		assert.ok(signal);
		const wait = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		return response([], "aborted", wait);
	});
	await assert.rejects(async () => ask("src", undefined, 1), /timed out/i);
});
