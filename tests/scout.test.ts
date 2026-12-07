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
	scoutExtension({
		registerTool(definition: ToolDefinition) {
			tool = definition;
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
	return {
		streamSimple,
		ask: (scope = "src", signal?: AbortSignal, timeoutSeconds?: number) =>
			tool?.execute(
				"scout-1",
				{ question: "Where is the entry point?", scope, timeoutSeconds },
				signal,
				undefined,
				ctx,
			),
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
					toolCall("read", { path: "entry.ts", offset: 2, limit: 1 }),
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

test("scope escape is blocked for read, search, and list", async () => {
	const { ask } = setup((_selected, context) => {
		if (context.messages.length === 2) {
			return response(
				[
					toolCall("read", { path: "../outside.ts" }, "parent"),
					toolCall("read", { path: "link.ts" }, "symlink"),
					toolCall("read", { path: join(cwd, "outside.ts") }, "absolute"),
					toolCall("search", { path: "link.ts", query: "private example" }),
					toolCall("list", { path: ".." }),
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
		const { ask, streamSimple } = setup((_selected, context) =>
			context.messages.length === 2
				? response([toolCall("search", { query: "const answer" })], "toolUse")
				: response([{ type: "text", text: "Scout finished." }]),
		);

		await ask();
		const search = streamSimple.mock.calls[1][1].messages.find(
			(message) => message.role === "toolResult",
		);
		assert.equal(search?.isError, false);
		const text = JSON.stringify(search?.content);
		assert.match(text, /src[/\\]entry\.ts:2:/);
		assert.match(text, /search incomplete/i);
	},
);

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
