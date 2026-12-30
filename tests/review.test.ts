import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	discoverAndLoadExtensions,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { afterEach, beforeEach, test, vi } from "vitest";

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
	maxTokens: 4000,
};
function response(
	content: Assistant["content"],
	stopReason: "stop" | "toolUse" = "toolUse",
): Stream {
	const message: Assistant = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	return {
		async *[Symbol.asyncIterator]() {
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
function call(name: string, args: ToolCall["arguments"], id = name): ToolCall {
	return { type: "toolCall" as const, id, name, arguments: args };
}
let cwd: string;
let base: string;
let head: string;
function git(...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function commit(message: string) {
	git("add", "--", "entry.ts", "AGENTS.md");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.test",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"--quiet",
		"-m",
		message,
	);
	return git("rev-parse", "HEAD");
}
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "pi-review-"));
	git("init", "--quiet");
	await writeFile(join(cwd, "entry.ts"), "export const value = 1;\n");
	await writeFile(join(cwd, "AGENTS.md"), "Preserve the public API.\n");
	base = commit("Initial");
	await writeFile(join(cwd, "entry.ts"), "export const value = 2;\n");
	head = commit("Change");
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});
async function setup(stream: StreamFn) {
	const loaded = await discoverAndLoadExtensions([resolve(".")], cwd, cwd);
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions.find((item) =>
		item.tools.has("review_pr"),
	);
	assert.ok(extension, "the package must expose the independent reviewer");
	const tool = extension.tools.get("review_pr")?.definition;
	assert.ok(tool);
	const streamSimple = vi.fn(stream);
	const ctx = {
		cwd,
		model,
		modelRegistry: { streamSimple },
	} as unknown as ExtensionToolContext;
	return {
		streamSimple,
		tool,
		review: (params: Record<string, unknown> = {}, signal?: AbortSignal) =>
			tool.execute(
				"review-1",
				{
					base,
					head,
					request: "Change the value without breaking consumers",
					...params,
				},
				signal,
				undefined,
				ctx,
			),
		shutdown: async () => {
			for (const handler of extension.handlers.get("session_shutdown") ?? [])
				await handler({ reason: "quit" }, ctx);
		},
	};
}

test("reviewer uses a fresh inspection-only context and returns findings pinned to commits", async () => {
	const reviewer = await setup((_model, context) => {
		if (context.messages.length === 2) {
			const system = context.messages[0];
			assert.equal(system.role, "system");
			assert.deepEqual(system.toolsAdded?.map((item) => item.name).sort(), [
				"diff",
				"read",
				"search",
				"submit_review",
			]);
			assert.match(
				JSON.stringify(context.messages[1]),
				/without breaking consumers/,
			);
			assert.match(
				JSON.stringify(context.messages[1]),
				/Preserve the public API/,
			);
			return response([
				call("read", { path: "entry.ts" }),
				call("diff", {}),
				call("search", { query: "value" }),
			]);
		}
		const results = context.messages.filter(
			(item) => item.role === "toolResult",
		);
		assert.match(
			JSON.stringify(results[0].content),
			/1: export const value = 2/,
		);
		assert.match(JSON.stringify(results[1].content), /-export const value = 1/);
		assert.match(JSON.stringify(results[2].content), /entry.ts:1:/);
		return response([
			call("submit_review", {
				findings: [
					{
						severity: "medium",
						path: "entry.ts",
						line: 1,
						problem: "The exported value changes",
						evidence: "Consumers previously received 1 and now receive 2.",
						proposal: "Keep the existing export stable.",
					},
				],
			}),
		]);
	});
	const result = await reviewer.review();
	assert.equal(result.isError, undefined);
	assert.deepEqual(result.structuredContent, {
		status: "completed",
		baseSha: base,
		headSha: head,
		findings: [
			{
				severity: "medium",
				path: "entry.ts",
				line: 1,
				problem: "The exported value changes",
				evidence: "Consumers previously received 1 and now receive 2.",
				proposal: "Keep the existing export stable.",
			},
		],
	});
	assert.equal(reviewer.streamSimple.mock.calls.length, 2);
	assert.equal(result.usage?.totalTokens, 30);
});

test("reviewer declares a schema for both findings and failure results", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [] })]),
	);
	assert.ok(reviewer.tool.outputSchema);
	Value.Assert(
		reviewer.tool.outputSchema,
		(await reviewer.review()).structuredContent,
	);
	Value.Assert(
		reviewer.tool.outputSchema,
		(await reviewer.review({ head: "missing-ref" })).structuredContent,
	);
});

test("reviewer emits an explicit no-findings result without claiming tests passed", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [] })]),
	);
	const result = await reviewer.review();
	assert.deepEqual(result.structuredContent, {
		status: "completed",
		baseSha: base,
		headSha: head,
		findings: [],
	});
	assert.match(JSON.stringify(result.content), /no findings/i);
	assert.doesNotMatch(
		JSON.stringify(result.content),
		/tests passed|ready to merge/i,
	);
});

test("reviewer reads committed source rather than dirty worktree content", async () => {
	await writeFile(join(cwd, "entry.ts"), "uncommitted private text\n");
	const reviewer = await setup((_model, context) => {
		if (context.messages.length === 2)
			return response([call("read", { path: "entry.ts" })]);
		assert.doesNotMatch(JSON.stringify(context), /uncommitted private text/);
		return response([call("submit_review", { findings: [] })]);
	});
	await reviewer.review();
	assert.equal(
		await readFile(join(cwd, "entry.ts"), "utf8"),
		"uncommitted private text\n",
	);
});

test("reviewer cannot execute write shell or MCP calls", async () => {
	const reviewer = await setup((_model, context) => {
		if (context.messages.length === 2)
			return response([
				call("bash", { command: "touch forbidden" }),
				call("write", { path: "entry.ts", content: "forbidden" }),
				call("mcp__github__create_review", {}),
			]);
		const results = context.messages.filter(
			(item) => item.role === "toolResult",
		);
		assert.equal(results.length, 3);
		assert.ok(results.every((item) => item.isError));
		return response([call("submit_review", { findings: [] })]);
	});
	await reviewer.review();
	assert.equal(
		await readFile(join(cwd, "entry.ts"), "utf8"),
		"export const value = 2;\n",
	);
	assert.equal(git("status", "--porcelain"), "");
});

test("invalid revisions are rejected before contacting a model", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [] })]),
	);
	const result = await reviewer.review({ head: "--help" });
	assert.equal(result.isError, true);
	assert.equal(reviewer.streamSimple.mock.calls.length, 0);
});

test("plain text is not accepted as a completed review", async () => {
	const reviewer = await setup(() =>
		response([{ type: "text", text: "Looks good" }], "stop"),
	);
	const result = await reviewer.review();
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /structured review/i);
});

test("finding citations must refer to a real line in the reviewed commit", async () => {
	const reviewer = await setup((_model, context) => {
		if (context.messages.length === 2)
			return response([
				call("submit_review", {
					findings: [
						{
							severity: "high",
							path: "../outside",
							line: 999,
							problem: "Invalid",
							evidence: "Invalid citation",
							proposal: "Keep the existing export stable.",
						},
					],
				}),
			]);
		const last = context.messages.at(-1);
		assert.equal(last?.role, "toolResult");
		assert.equal(last.isError, true);
		return response(
			[{ type: "text", text: "Cannot substantiate findings" }],
			"stop",
		);
	});
	assert.equal((await reviewer.review()).isError, true);
});

test("driver agreement with a finding is not authority to implement it", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [] })]),
	);
	assert.match(
		reviewer.tool.promptGuidelines?.join(" ") ?? "",
		/agreement with a finding.*does not authorize implementation/i,
	);
});

test("follow-up ties addressed and still-open feedback to the previous head", async () => {
	const previousHead = head;
	await writeFile(join(cwd, "entry.ts"), "export const value = 3;\n");
	head = commit("Driver revision");
	const findings = [
		{
			severity: "medium",
			path: "entry.ts",
			line: 1,
			problem: "Existing clients expect the original value.",
			evidence: "The new head still sets a different value.",
			proposal: "Keep the existing export stable.",
		},
	];
	const followUp: ToolCall["arguments"]["followUp"] = [
		{ id: "fixed", status: "addressed", evidence: "No longer outputs 2." },
		{
			id: "open",
			status: "still-open",
			evidence: "Still different.",
			findingIndex: 0,
		},
	];
	const reviewer = await setup((_model, context) => {
		if (context.messages.length === 2) {
			assert.match(
				JSON.stringify(context.messages[1]),
				/previously published/i,
			);
			return response([call("diff", { sincePrevious: true })]);
		}
		assert.match(
			JSON.stringify(context.messages.at(-1)),
			/-export const value = 2/,
		);
		return response([call("submit_review", { findings, followUp })]);
	});
	const result = await reviewer.review({
		previous: {
			head: previousHead,
			threads: [
				{ id: "fixed", problem: "Do not return 2." },
				{ id: "open", problem: "Preserve the old export." },
			],
		},
	});
	assert.deepEqual(result.structuredContent, {
		status: "completed",
		baseSha: base,
		headSha: head,
		findings,
		previousHeadSha: previousHead,
		followUp,
	});
	assert.ok(reviewer.tool.outputSchema);
	Value.Assert(reviewer.tool.outputSchema, result.structuredContent);
});

test("follow-up cannot silently omit a previously published thread", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [], followUp: [] })]),
	);
	const result = await reviewer.review({
		maxRequests: 1,
		previous: {
			head: base,
			threads: [{ id: "open", problem: "Check this again." }],
		},
	});
	assert.equal(result.isError, true);
});

test("draft batches new inline findings and falls back to the body for missing anchors", async () => {
	const note = {
		severity: "medium",
		path: "entry.ts",
		line: 2,
		problem: "New behavior",
		evidence: "Observable regression",
		proposal: "Keep it stable.",
	};
	const findings = [
		note,
		{
			...note,
			side: "base",
			path: "old.ts",
			line: 2,
			problem: "Removed behavior",
		},
		{ ...note, line: 40, problem: "Outside GitHub hunk" },
		{ ...note, line: 3, problem: "Already in a thread" },
	];
	await writeFile(
		join(cwd, "review.json"),
		JSON.stringify({
			status: "completed",
			baseSha: base,
			headSha: head,
			findings,
			followUp: [
				{
					id: "original-thread",
					status: "still-open",
					evidence: "Unchanged.",
					findingIndex: 3,
				},
			],
		}),
	);
	await writeFile(
		join(cwd, "files.json"),
		JSON.stringify([
			[
				{
					filename: "entry.ts",
					previous_filename: "old.ts",
					patch: "@@ -1,3 +1,3 @@\n context\n-old\n+new\n tail",
				},
			],
		]),
	);
	const draft = JSON.parse(
		execFileSync(
			process.execPath,
			[
				resolve("skills/review-pr/scripts/prepare-review.mjs"),
				join(cwd, "review.json"),
				join(cwd, "files.json"),
			],
			{ encoding: "utf8" },
		),
	);
	assert.equal(draft.commit_id, head);
	assert.equal(draft.event, "COMMENT");
	assert.deepEqual(
		draft.comments.map(
			({ path, line, side }: { path: string; line: number; side: string }) => ({
				path,
				line,
				side,
			}),
		),
		[
			{ path: "entry.ts", line: 2, side: "RIGHT" },
			{ path: "entry.ts", line: 2, side: "LEFT" },
		],
	);
	assert.match(draft.comments[0].body, /Keep it stable/);
	assert.match(draft.body, /Outside GitHub hunk/);
	assert.match(draft.body, /original-thread/);
	assert.doesNotMatch(JSON.stringify(draft), /Already in a thread/);
});

test("reviewer stops after its bounded request budget", async () => {
	const reviewer = await setup(() => response([call("diff", {})]));
	const result = await reviewer.review({ maxRequests: 2 });
	assert.equal(result.isError, true);
	assert.equal(reviewer.streamSimple.mock.calls.length, 2);
});

test("an already cancelled review does not contact a model", async () => {
	const reviewer = await setup(() =>
		response([call("submit_review", { findings: [] })]),
	);
	const controller = new AbortController();
	controller.abort();
	assert.equal((await reviewer.review({}, controller.signal)).isError, true);
	assert.equal(reviewer.streamSimple.mock.calls.length, 0);
});
