import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	discoverAndLoadExtensions,
	type ExtensionToolContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";

let cwd: string;
let head: string;
function git(...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function commit() {
	git("add", "--", "entry.ts");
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
		"Change",
	);
	return git("rev-parse", "HEAD");
}
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "pi-cycle-"));
	git("init", "--quiet");
	await writeFile(join(cwd, "entry.ts"), "value = 1\n");
	head = commit();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(cwd, { recursive: true, force: true });
});
type Handler = (
	name: string,
	args: Record<string, unknown>,
) => Promise<unknown>;
async function setup(
	handler?: Handler,
	session = SessionManager.inMemory(cwd),
) {
	const loaded = await discoverAndLoadExtensions([resolve(".")], cwd, cwd);
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions.find((item) =>
		item.tools.has("pr_cycle"),
	);
	const tool = extension?.tools.get("pr_cycle")?.definition;
	assert.ok(extension);
	assert.ok(tool, "the package must expose the bounded controller");
	loaded.runtime.appendEntry = (type, data) => {
		session.appendCustomEntry(type, data);
	};
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	const signals: AbortSignal[] = [];
	const ctx = {
		cwd,
		sessionManager: session,
		async executeTool(
			name: string,
			args: Record<string, unknown>,
			options: { signal: AbortSignal },
		) {
			calls.push({ name, args });
			signals.push(options.signal);
			const data = handler
				? await handler(name, args)
				: name === "review_pr"
					? {
							status: "completed",
							baseSha: args.base,
							headSha: args.head,
							findings: [],
						}
					: undefined;
			return {
				isError: false,
				result: {
					content: [{ type: "text", text: "result" }],
					details: {},
					...(data ? { structuredContent: data } : {}),
				},
			};
		},
	} as unknown as ExtensionToolContext;
	const run = (input: Record<string, unknown>, signal?: AbortSignal) =>
		tool.execute("cycle", input, signal, undefined, ctx);
	return {
		calls,
		session,
		signals,
		async shutdown() {
			for (const handler of extension.handlers.get("session_shutdown") ?? [])
				await handler({ reason: "reload" }, ctx);
		},
		run,
		start: (extra: Record<string, unknown> = {}) =>
			run({
				action: "start",
				base: head,
				request: "Preserve compatibility",
				verifyCommand: "npm run check",
				...extra,
			}),
	};
}
function state(result: { structuredContent?: unknown }) {
	return result.structuredContent as {
		id: string;
		status: string;
		reason?: string;
		rounds: number;
		reservedRequests: number;
	};
}
const findings = [
	{
		severity: "medium",
		path: "entry.ts",
		line: 1,
		problem: "Unexpected value",
		evidence: "Wrong value",
	},
];
async function repairing(name: string, args: Record<string, unknown>) {
	if (name === "review_pr")
		return {
			status: "completed",
			baseSha: args.base,
			headSha: args.head,
			findings,
		};
	if (name === "fix_pr") {
		await writeFile(join(cwd, "entry.ts"), "value = 2\n");
		return {
			status: "completed",
			reviewedHeadSha: head,
			headSha: head,
			outcomes: [{ index: 0, resolution: "fixed", reason: "Changed value" }],
			verification: "passed",
			worktreeChanged: true,
		};
	}
	return undefined;
}

test("no-findings review still requires gated verification before readiness", async () => {
	const controller = await setup();
	const result = state(await controller.start());
	assert.equal(result.status, "ready_for_human");
	assert.deepEqual(
		controller.calls.map((item) => item.name),
		["review_pr", "bash"],
	);
	assert.equal(controller.calls[0].args.head, head);
	assert.deepEqual(controller.calls[1].args, { command: "npm run check" });
});

test("local repairs stop for a separately authorized committed revision", async () => {
	const controller = await setup(repairing);
	const first = state(await controller.start());
	assert.equal(first.status, "awaiting_revision");
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.equal(await readFile(join(cwd, "entry.ts"), "utf8"), "value = 2\n");
	const unchanged = state(
		await controller.run({ action: "advance", id: first.id }),
	);
	assert.equal(unchanged.status, "awaiting_revision");
	assert.match(unchanged.reason ?? "", /unchanged/i);
	assert.equal(controller.calls.length, 2);
});

test("new revisions receive fresh review and repeated problems stop the cycle", async () => {
	const controller = await setup(repairing);
	const first = state(await controller.start());
	const next = commit();
	const result = state(
		await controller.run({ action: "advance", id: first.id }),
	);
	assert.equal(result.status, "blocked");
	assert.match(result.reason ?? "", /repeat/i);
	assert.equal(controller.calls[2].args.head, next);
	assert.equal(
		controller.calls.filter((item) => item.name === "fix_pr").length,
		1,
	);
});

test("failed fixer verification blocks instead of requesting a commit", async () => {
	const controller = await setup(async (name, args) => {
		const data = await repairing(name, args);
		return name === "fix_pr"
			? { ...(data as object), verification: "failed" }
			: data;
	});
	const result = state(await controller.start());
	assert.equal(result.status, "blocked");
	assert.match(result.reason ?? "", /verification/i);
});

test("human blockers are not cleared just because some files changed", async () => {
	const controller = await setup(async (name, args) => {
		const data = await repairing(name, args);
		return name === "fix_pr"
			? {
					...(data as object),
					outcomes: [
						{
							index: 0,
							resolution: "blocked",
							reason: "Requires a product decision",
						},
					],
				}
			: data;
	});
	assert.equal(state(await controller.start()).status, "blocked");
});

test("request allowances and round budgets survive session restoration", async () => {
	const controller = await setup(repairing);
	const first = state(await controller.start({ maxRounds: 1 }));
	commit();
	const restored = await setup(repairing, controller.session);
	const result = state(
		await restored.run({ action: "advance", id: first.id, maxRounds: 5 }),
	);
	assert.equal(result.status, "limit_reached");
	assert.deepEqual(restored.calls, []);
	const entries = controller.session
		.getBranch()
		.filter((entry) => entry.type === "custom");
	assert.equal(
		(entries[0].data as { state: { reservedRequests: number } }).state
			.reservedRequests,
		0,
	);
});

test("exhausted request allowance prevents launching a fixer", async () => {
	const controller = await setup(repairing);
	const result = state(await controller.start({ maxRequests: 1 }));
	assert.equal(result.status, "limit_reached");
	assert.deepEqual(
		controller.calls.map((item) => item.name),
		["review_pr"],
	);
	assert.equal(controller.calls[0].args.maxRequests, 1);
});

test("stale reviewer results never authorize fixes or verification", async () => {
	const controller = await setup(async () => ({
		status: "completed",
		baseSha: head,
		headSha: "0".repeat(40),
		findings: [],
	}));
	const result = state(await controller.start());
	assert.equal(result.status, "blocked");
	assert.match(result.reason ?? "", /stale/i);
	assert.equal(controller.calls.length, 1);
});

test("a held writer lock prevents verification even when the reviewer has no findings", async () => {
	const lock = git(
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"pi-fix.lock",
	);
	await writeFile(lock, "other owner");
	const controller = await setup();
	assert.equal(state(await controller.start()).status, "blocked");
	assert.equal(controller.calls.length, 1);
	assert.equal(await readFile(lock, "utf8"), "other owner");
});

test("expired cycles stop before another model request", async () => {
	const controller = await setup(repairing);
	const first = state(await controller.start({ timeoutSeconds: 60 }));
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
	assert.equal(
		state(await controller.run({ action: "advance", id: first.id })).status,
		"limit_reached",
	);
	assert.equal(controller.calls.length, 2);
});

test("a competing advance does not detach cancellation from the active run", async () => {
	let enter: () => void = () => {};
	let release: () => void = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const controller = await setup(async (_name, args) => {
		enter();
		await gate;
		return {
			status: "completed",
			baseSha: args.base,
			headSha: args.head,
			findings: [],
		};
	});
	const pending = controller.start();
	await entered;
	try {
		const last = controller.session.getBranch().at(-1);
		assert.equal(last?.type, "custom");
		const id = (last.data as { state: { id: string } }).state.id;
		await controller.run({ action: "advance", id });
		await controller.shutdown();
		assert.equal(controller.signals[0].aborted, true);
	} finally {
		release();
		await pending;
	}
});

test("dirty initial checkouts are preserved without launching roles", async () => {
	await writeFile(join(cwd, "entry.ts"), "user work\n");
	const controller = await setup();
	assert.equal(state(await controller.start()).status, "blocked");
	assert.deepEqual(controller.calls, []);
	assert.equal(await readFile(join(cwd, "entry.ts"), "utf8"), "user work\n");
});
