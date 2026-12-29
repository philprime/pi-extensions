import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	createEditTool,
	createReadTool,
	createWriteTool,
	discoverAndLoadExtensions,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";

type Model = NonNullable<ExtensionToolContext["model"]>;
type StreamFn = ExtensionToolContext["modelRegistry"]["streamSimple"];
type Stream = ReturnType<StreamFn>;
type Assistant = Awaited<ReturnType<Stream["result"]>>;
type Call = Extract<Assistant["content"][number], { type: "toolCall" }>;
const model: Model = {
	id: "test",
	name: "Test",
	type: "chat",
	provider: "openai",
	api: "openai-responses",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_000,
	maxTokens: 4000,
};
function call(name: string, args: Call["arguments"], id = name): Call {
	return { type: "toolCall", id, name, arguments: args };
}
function response(content: Assistant["content"]): Stream {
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
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
	return {
		async *[Symbol.asyncIterator]() {
			yield {
				type: "start",
				partial: { ...message, content: [], stopReason: "pending" },
			};
			yield { type: "done", reason: "toolUse", message };
		},
		async result() {
			return message;
		},
	} as unknown as Stream;
}
let cwd: string;
let head: string;
function git(...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "pi-fix-"));
	git("init", "--quiet");
	await writeFile(join(cwd, "entry.ts"), "export const value = 2;\n");
	await writeFile(join(cwd, "AGENTS.md"), "Preserve the public interface.\n");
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
		"Initial",
	);
	head = git("rev-parse", "HEAD");
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});
async function setup(stream: StreamFn, verified = true, partialEdit = false) {
	const loaded = await discoverAndLoadExtensions([resolve(".")], cwd, cwd);
	assert.deepEqual(loaded.errors, []);
	const definition = loaded.extensions
		.flatMap((item) => [...item.tools.values()])
		.find((item) => item.definition.name === "fix_pr")?.definition;
	assert.ok(definition, "the package must expose the separate fixer");
	const tools = [
		createReadTool(cwd),
		createEditTool(cwd),
		createWriteTool(cwd),
	];
	const forwarded: { name: string; args: unknown }[] = [];
	const streamSimple = vi.fn(stream);
	const ctx = {
		cwd,
		model,
		tools,
		modelRegistry: { streamSimple },
		async executeTool(
			name: string,
			args: unknown,
			options: { signal?: AbortSignal },
		) {
			forwarded.push({ name, args });
			if (name === "bash")
				return {
					result: {
						content: [
							{
								type: "text",
								text: verified ? "checks passed" : "permission denied",
							},
						],
						details: {},
					},
					isError: !verified,
				};
			if (name === "edit" && partialEdit) {
				await writeFile(join(cwd, "entry.ts"), "partial mutation\n");
				return {
					result: {
						content: [{ type: "text", text: "write failed after mutation" }],
						details: {},
					},
					isError: true,
				};
			}
			const tool = tools.find((item) => item.name === name);
			assert.ok(tool);
			return {
				result: await tool.execute("nested", args as never, options.signal),
				isError: false,
			};
		},
	} as unknown as ExtensionToolContext;
	const review = {
		status: "completed",
		baseSha: head,
		headSha: head,
		findings: [
			{
				severity: "medium",
				path: "entry.ts",
				line: 1,
				problem: "Unexpected value",
				evidence: "Expected 1, got 2",
			},
		],
	};
	return {
		forwarded,
		streamSimple,
		fix: (extra: Record<string, unknown> = {}) =>
			definition.execute(
				"fix-1",
				{
					request: "Restore compatibility",
					review,
					verifyCommand: "npm run check",
					...extra,
				},
				undefined,
				undefined,
				ctx,
			),
	};
}
const outcomes = [
	{ index: 0, resolution: "fixed", reason: "Restored the original value" },
];

test("fixer uses fresh role context and permission-gated file tools plus an exact verification command", async () => {
	const fixer = await setup((_model, context) => {
		if (context.messages.length === 2) {
			const system = context.messages[0];
			assert.equal(system.role, "system");
			assert.deepEqual(system.toolsAdded?.map((item) => item.name).sort(), [
				"edit",
				"read",
				"submit_fix",
				"verify",
				"write",
			]);
			assert.match(
				JSON.stringify(context.messages[1]),
				/Restore compatibility/,
			);
			assert.doesNotMatch(JSON.stringify(context.messages[1]), /Iterate PR/);
			assert.match(
				JSON.stringify(context.messages[1]),
				/Preserve the public interface/,
			);
			return response([
				call("edit", {
					path: "entry.ts",
					oldText: "value = 2",
					newText: "value = 1",
				}),
				call("verify", {}),
			]);
		}
		return response([call("submit_fix", { outcomes })]);
	});
	const result = await fixer.fix();
	assert.equal(result.isError, undefined);
	assert.equal(
		await readFile(join(cwd, "entry.ts"), "utf8"),
		"export const value = 1;\n",
	);
	assert.deepEqual(
		fixer.forwarded.map((item) => item.name),
		["read", "edit", "bash"],
	);
	assert.deepEqual(fixer.forwarded[2].args, { command: "npm run check" });
	assert.deepEqual(result.structuredContent, {
		status: "completed",
		reviewedHeadSha: head,
		headSha: head,
		outcomes,
		verification: "passed",
		worktreeChanged: true,
	});
});

test("stale review and CI heads are rejected before launching the fixer", async () => {
	const fixer = await setup(() => response([call("submit_fix", { outcomes })]));
	assert.equal(
		(
			await fixer.fix({
				review: {
					status: "completed",
					baseSha: head,
					headSha: "0".repeat(40),
					findings: [],
				},
			})
		).isError,
		true,
	);
	assert.equal(
		(
			await fixer.fix({
				ci: { headSha: "0".repeat(40), evidence: "Old failure" },
			})
		).isError,
		true,
	);
	assert.equal(fixer.streamSimple.mock.calls.length, 0);
});

test("fixer refuses preexisting work rather than overwriting it", async () => {
	await writeFile(join(cwd, "entry.ts"), "user work\n");
	const fixer = await setup(() => response([call("submit_fix", { outcomes })]));
	assert.equal((await fixer.fix()).isError, true);
	assert.equal(fixer.streamSimple.mock.calls.length, 0);
	assert.equal(await readFile(join(cwd, "entry.ts"), "utf8"), "user work\n");
});

test("fixer cannot replace verification with arbitrary shell or mutate VCS metadata", async () => {
	const fixer = await setup((_model, context) => {
		if (context.messages.length === 2)
			return response([
				call("bash", { command: "git push" }),
				call("write", { path: ".git/config", content: "forbidden" }),
				call("write", { path: "../outside", content: "forbidden" }),
			]);
		const results = context.messages.filter(
			(item) => item.role === "toolResult",
		);
		assert.ok(results.every((item) => item.isError));
		return response([
			call("submit_fix", {
				outcomes: [
					{ index: 0, resolution: "blocked", reason: "Needs a human decision" },
				],
			}),
		]);
	});
	const result = await fixer.fix();
	assert.equal(result.isError, undefined);
	assert.deepEqual(
		fixer.forwarded.map((item) => item.name),
		["read"],
	);
	assert.equal(git("status", "--porcelain"), "");
});

test("verification failure cannot be reported as passed", async () => {
	const fixer = await setup(
		(_model, context) =>
			context.messages.length === 2
				? response([call("verify", {})])
				: response([call("submit_fix", { outcomes })]),
		false,
	);
	const result = await fixer.fix();
	assert.equal(
		(result.structuredContent as { verification: string }).verification,
		"failed",
	);
});

test("edits invalidate earlier verification", async () => {
	const fixer = await setup((_model, context) =>
		context.messages.length === 2
			? response([
					call("verify", {}),
					call("edit", {
						path: "entry.ts",
						oldText: "value = 2",
						newText: "value = 1",
					}),
				])
			: response([call("submit_fix", { outcomes })]),
	);
	assert.equal(
		((await fixer.fix()).structuredContent as { verification: string })
			.verification,
		"not-run",
	);
});

test("a failed mutation cannot retain an earlier verification pass", async () => {
	const fixer = await setup(
		(_model, context) =>
			context.messages.length === 2
				? response([
						call("verify", {}),
						call("edit", {
							path: "entry.ts",
							oldText: "value = 2",
							newText: "value = 1",
						}),
					])
				: response([call("submit_fix", { outcomes })]),
		true,
		true,
	);
	assert.equal(
		((await fixer.fix()).structuredContent as { verification: string })
			.verification,
		"not-run",
	);
});

test("a second fixer cannot take the checkout while its exclusive lock is held", async () => {
	const lock = git(
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"pi-fix.lock",
	);
	await writeFile(lock, "another owner");
	const fixer = await setup(() => response([call("submit_fix", { outcomes })]));
	assert.equal((await fixer.fix()).isError, true);
	assert.equal(fixer.streamSimple.mock.calls.length, 0);
	assert.equal(await readFile(lock, "utf8"), "another owner");
});

test("fixer reports declined findings with reasons instead of blindly changing code", async () => {
	const declined = [
		{
			index: 0,
			resolution: "declined",
			reason: "The original request explicitly changes this value",
		},
	];
	const fixer = await setup(() =>
		response([call("submit_fix", { outcomes: declined })]),
	);
	const result = await fixer.fix();
	assert.equal(
		(result.structuredContent as { worktreeChanged: boolean }).worktreeChanged,
		false,
	);
	assert.deepEqual(
		(result.structuredContent as { outcomes: unknown }).outcomes,
		declined,
	);
	assert.equal(git("status", "--porcelain"), "");
});
