import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	createAgentSession,
	createCodemodeExtension,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import permissionsExtension from "../extensions/permissions.ts";
import {
	checkoutIdentity,
	githubOrigin,
	projectSandboxEnabled,
} from "../extensions/project-sandbox.ts";
import runExtension from "../extensions/run.ts";

vi.mock("../extensions/project-sandbox.ts", { spy: true });

const temporaryDirectories: string[] = [];
function project(allow: string[] = [], deny: string[] = []) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "background-permissions-"));
	temporaryDirectories.push(cwd);
	fs.mkdirSync(path.join(cwd, ".pi"));
	fs.writeFileSync(
		path.join(cwd, ".pi", "permissions.json"),
		JSON.stringify({
			permissions: { allow, deny },
		}),
	);
	return cwd;
}

const instances: { shutdown(reason: string): Promise<void> }[] = [];
function extension(
	hasUI = true,
	select = async () => "Yes",
	cwd = project(),
	session = SessionManager.inMemory(cwd),
) {
	const commands = new Map<
		string,
		(args: string, ctx: ExtensionCommandContext) => Promise<void>
	>();
	const tools = new Map<string, ToolDefinition>();
	type Handler = (
		event: {
			reason?: string;
			toolName?: string;
			input?: unknown;
			parentToolCallId?: string;
		},
		ctx: ExtensionContext,
	) => Promise<{ block?: boolean; reason?: string } | undefined>;
	const handlers = new Map<string, Handler[]>();
	const notifications: string[] = [];
	const messages: {
		message: Parameters<ExtensionAPI["sendMessage"]>[0];
		options: Parameters<ExtensionAPI["sendMessage"]>[1];
	}[] = [];
	let live = true;
	const prompts: Array<{ message: string; options: string[] }> = [];
	const ctx = {
		cwd,
		hasUI,
		sessionManager: session,
		ui: {
			confirm: async () => (await select()) !== "No",
			notify(message: string) {
				notifications.push(message);
			},
			async select(message: string, options: string[]) {
				prompts.push({ message, options });
				return select();
			},
			async editor(_title: string, initialValue: string) {
				return initialValue;
			},
		},
	} as unknown as ExtensionCommandContext;
	const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue({
		stdout: "host fixture output",
		stderr: "",
		code: 0,
		killed: false,
		truncated: false,
	});
	const api = {
		exec(command, args, options) {
			return exec(command, args, options);
		},
		sendMessage(message, options) {
			assert.ok(live, "must not deliver through a retired extension runtime");
			messages.push({ message, options });
			session.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display ?? true,
				message.details,
			);
		},
		registerCommand(name, command) {
			commands.set(name, command.handler);
		},
		registerTool(tool) {
			tools.set(tool.name, tool as unknown as ToolDefinition);
		},
		on(name, handler) {
			const registered = handlers.get(name) ?? [];
			registered.push(handler as never);
			handlers.set(name, registered);
		},
	} as ExtensionAPI;
	permissionsExtension(api);
	runExtension(api);
	const ready = Promise.all(
		(handlers.get("session_start") ?? []).map((handler) =>
			handler({ reason: "startup" }, ctx),
		),
	);
	const instance = {
		exec,
		notifications,
		messages,
		session,
		prompts,
		ctx,
		guidance(name = "background") {
			const tool = tools.get(name);
			assert.ok(tool);
			return {
				snippet: tool.promptSnippet,
				guidelines: tool.promptGuidelines ?? [],
			};
		},
		async command(args: string) {
			await ready;
			const handler = commands.get("bg");
			assert.ok(handler);
			await handler(args, ctx);
		},
		async tool(
			action: string,
			args: Record<string, unknown> = {},
			parentToolCallId?: string,
			signal = new AbortController().signal,
		) {
			return instance.invoke(
				"background",
				{ action, ...args },
				parentToolCallId,
				signal,
			);
		},
		async invoke(
			toolName: string,
			input: Record<string, unknown>,
			parentToolCallId?: string,
			signal = new AbortController().signal,
		) {
			await ready;
			for (const handler of handlers.get("tool_call") ?? []) {
				const approval = await handler(
					{
						toolName,
						input,
						parentToolCallId,
					},
					ctx,
				);
				if (approval?.block)
					return {
						content: [
							{ type: "text" as const, text: approval.reason ?? "Blocked" },
						],
						details: {},
						isError: true,
					};
			}
			const tool =
				tools.get(toolName) ??
				(toolName === "read"
					? (createReadToolDefinition(cwd) as unknown as ToolDefinition)
					: toolName === "write"
						? (createWriteToolDefinition(cwd) as unknown as ToolDefinition)
						: undefined);
			assert.ok(tool, `Expected ${toolName} to be registered`);
			const result = await tool.execute(
				"test",
				input,
				signal,
				() => {},
				ctx as never,
			);
			const content = result.content[0];
			assert.ok(content?.type === "text");
			return { ...result, content: [content] };
		},
		async shutdown(reason: string) {
			await ready;
			live = false;
			for (const handler of handlers.get("session_shutdown") ?? [])
				await handler({ reason }, ctx);
		},
	};
	instances.push(instance);
	return instance;
}

beforeEach(() => {
	// Exercise the approval-based background runner on every test host.
	vi.mocked(projectSandboxEnabled).mockReturnValue(false);
});

function useNativePolicy() {
	vi.mocked(projectSandboxEnabled).mockReset();
}

afterEach(async () => {
	try {
		for (const instance of instances.splice(0)) await instance.shutdown("quit");
		for (const directory of temporaryDirectories.splice(0))
			fs.rmSync(directory, { recursive: true, force: true });
	} finally {
		vi.unstubAllEnvs();
	}
});

describe("host command requests", () => {
	const request = {
		command: "git push -u origin feature",
		reason: "Publish the approved changes",
	};
	let cwd: string;
	let bin: string;
	beforeEach(() => {
		vi.mocked(projectSandboxEnabled).mockReturnValue(true);
		cwd = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "host-request-")),
		);
		temporaryDirectories.push(cwd);
		bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-bin-")));
		temporaryDirectories.push(bin);
		for (const name of ["git", "gh"])
			fs.writeFileSync(path.join(bin, name), "fixture", { mode: 0o700 });
		vi.stubEnv("PATH", bin);
		vi.stubEnv("PI_CODING_AGENT_DIR", bin);
		vi.stubEnv("GH_HOST", undefined);
	});
	afterEach(() => {
		vi.mocked(checkoutIdentity).mockReset();
		vi.mocked(githubOrigin)?.mockReset();
	});
	function policy(settings: object) {
		fs.writeFileSync(
			path.join(bin, "execution-policy.json"),
			JSON.stringify(settings),
		);
	}
	test("trusted policy permits scoped reads without permitting writes or unrelated repositories", async () => {
		identity();
		policy({
			github: { executable: path.join(bin, "gh"), repositories: ["org/repo"] },
			rules: [
				{ prefix: ["gh"], decision: "allow" },
				{ prefix: ["gh", "pr", "checks"], decision: "prompt" },
				{ prefix: ["gh", "pr", "merge"], decision: "forbidden" },
			],
		});
		const pi = extension(true, async () => "Deny", cwd);
		const run = (command: string) =>
			pi.invoke("request_host_command", { command, reason: "check" });
		assert.notEqual((await run("gh pr list -R org/repo")).isError, true);
		assert.equal(pi.prompts.length, 0);
		assert.match(
			(await run("gh pr merge 1 -R org/repo")).content[0].text,
			/forbidden/i,
		);
		assert.equal(pi.prompts.length, 0);
		for (const command of [
			"gh pr create -R org/repo",
			"gh pr list -R other/repo",
			"gh pr checks 1 -R org/repo",
			"gh pr list --web -R org/repo",
		])
			assert.equal((await run(command)).isError, true);
		assert.equal(pi.prompts.length, 4);
		assert.equal(pi.exec.mock.calls.length, 1);
	});
	test("bare GitHub reads pin origin and never silently follow a changed remote", async () => {
		identity();
		vi.mocked(githubOrigin).mockReturnValue("org/repo");
		policy({
			github: { executable: path.join(bin, "gh"), repositories: ["org/repo"] },
		});
		const pi = extension(true, async () => "Deny", cwd);
		const run = () =>
			pi.invoke("request_host_command", { ...request, command: "gh pr list" });
		assert.notEqual((await run()).isError, true);
		assert.deepEqual(pi.exec.mock.calls[0][1], [
			"pr",
			"list",
			"-R",
			"org/repo",
		]);
		vi.mocked(githubOrigin).mockReturnValue("other/repo");
		assert.equal((await run()).isError, true);
		assert.equal(pi.exec.mock.calls.length, 1);
	});
	test("read-only profile and invalid policy fail closed before host approval", async () => {
		identity();
		const pi = extension(true, async () => "Run on host once", cwd);
		for (const settings of [
			{ profile: "read-only" },
			{ profile: "oops" },
			{ unexpected: true },
		]) {
			policy(settings);
			assert.equal(
				(await pi.invoke("request_host_command", request)).isError,
				true,
			);
		}
		assert.equal(pi.prompts.length, 0);
		assert.equal(pi.exec.mock.calls.length, 0);
	});
	test("Jev reviews only scoped reads, not publication, with user fallback on uncertainty", async () => {
		identity();
		policy({
			reviewer: "jev",
			github: { executable: path.join(bin, "gh"), repositories: ["org/repo"] },
		});
		const pi = extension(true, async () => "Deny", cwd);
		const classify = vi
			.fn()
			.mockResolvedValueOnce({
				stopReason: "stop",
				answers: { risk: { type: "choice", probabilities: { low: 0.999 } } },
			})
			.mockRejectedValueOnce(new Error("offline"));
		Object.assign(pi.ctx, {
			modelRegistry: { getModelOfType: () => ({}), classify },
		});
		const run = (command: string) =>
			pi.invoke("request_host_command", { command, reason: "private reason" });
		assert.notEqual((await run("gh pr list -R org/repo")).isError, true);
		assert.equal((await run("gh pr view 12 -R org/repo")).isError, true);
		assert.equal((await run("gh pr create -R org/repo")).isError, true);
		assert.equal(classify.mock.calls.length, 2);
		assert.doesNotMatch(
			JSON.stringify(classify.mock.calls),
			/private reason|org\/repo/,
		);
		assert.equal(pi.prompts.length, 2);
		assert.equal(pi.exec.mock.calls.length, 1);
	});
	function identity(head = "a".repeat(40)) {
		const dir = { directory: cwd, device: 1n, inode: 2n };
		vi.mocked(checkoutIdentity).mockReturnValue({
			head,
			working: dir,
			checkout: dir,
		});
	}
	test("user runs exactly one literal command per decision", async () => {
		identity();
		const pi = extension(true, async () => "Run on host once", cwd);
		const original = { ...request };
		const result = await pi.invoke("request_host_command", original);
		assert.notEqual(result.isError, true, result.content[0].text);
		assert.match(result.content[0].text, /host fixture output/);
		assert.equal(pi.exec.mock.calls.length, 1);
		const [program, args, options] = pi.exec.mock.calls[0];
		assert.equal(path.basename(program), "git");
		assert.deepEqual(args, ["push", "-u", "origin", "feature"]);
		assert.equal(options?.cwd, cwd);
		assert.deepEqual(pi.prompts[0].options, [
			"Run on host once",
			"Deny",
			"Show details",
		]);
		assert.ok(!pi.prompts[0].message.includes(cwd));
		assert.ok(!pi.prompts[0].message.includes(program));
		assert.ok(!pi.prompts[0].message.includes("a".repeat(40)));
		for (const value of [
			request.command,
			request.reason,
			path.basename(cwd),
			"credentials",
			"network",
			"model",
		])
			assert.ok(pi.prompts[0].message.includes(value));
		await pi.invoke("request_host_command", {
			...request,
			command: "gh pr create --title 'Quoted title'",
		});
		assert.equal(pi.prompts.length, 2);
		assert.deepEqual(pi.exec.mock.calls[1][1], [
			"pr",
			"create",
			"--title",
			"Quoted title",
		]);
	});
	test("read-only profile blocks agent edits and extra output requests before execution", async () => {
		identity();
		policy({ profile: "read-only" });
		const pi = extension(true, async () => "Allow once", cwd);
		for (const name of ["edit", "write"]) {
			const result = await pi.invoke(name, {
				path: "target",
				content: "changed",
			});
			assert.match(result.content[0].text, /read-only profile/i);
		}
		assert.equal(pi.prompts.length, 0);
	});
	test("policy changes invalidate a pending user decision", async () => {
		identity();
		const pi = extension(
			true,
			async () => {
				policy({ rules: [{ prefix: ["git", "push"], decision: "forbidden" }] });
				return "Run on host once";
			},
			cwd,
		);
		const result = await pi.invoke("request_host_command", request);
		assert.match(result.content[0].text, /forbidden/);
		assert.equal(pi.exec.mock.calls.length, 0);
	});
	test("showing host details never authorizes a command", async () => {
		identity();
		const replies = ["Show details", "Hide details", "Deny"];
		const pi = extension(true, async () => replies.shift() ?? "Deny", cwd);
		await pi.invoke("request_host_command", request);
		assert.equal(pi.exec.mock.calls.length, 0);
		assert.equal(pi.prompts.length, 3);
		for (const value of [cwd, path.join(bin, "git"), "a".repeat(40)])
			assert.ok(pi.prompts[1].message.includes(value));
		assert.equal(pi.prompts[1].options[0], "Run on host once");
		assert.equal(pi.prompts[2].message, pi.prompts[0].message);
	});
	test("host requests never run headlessly, on denial, or after a session or revision change", async () => {
		for (const scenario of [
			"no UI",
			"deny",
			"session",
			"revision",
			"executable",
			"cancel",
		]) {
			identity();
			const controller = new AbortController();
			const pi = extension(
				scenario !== "no UI",
				async () => {
					if (scenario === "session") await pi.shutdown("quit");
					if (scenario === "revision") identity("b".repeat(40));
					if (scenario === "executable")
						fs.renameSync(path.join(bin, "gh"), path.join(bin, "git"));
					if (scenario === "cancel") controller.abort();
					return scenario === "deny" ? "Deny" : "Run on host once";
				},
				cwd,
			);
			const result = await pi.invoke(
				"request_host_command",
				request,
				undefined,
				controller.signal,
			);
			assert.equal(result.isError, true, scenario);
			assert.equal(pi.prompts.length, scenario === "no UI" ? 0 : 1, scenario);
			assert.equal(pi.exec.mock.calls.length, 0);
		}
	});
	const batch = {
		...request,
		thenCommands: [
			"gh pr create -R org/repo --draft --title 'New layer'",
			"gh stack link 21 22 @created-pr",
		],
	};
	const ok = {
		code: 0,
		killed: false,
		truncated: false,
		stdout: "done",
		stderr: "",
	};
	test("one decision covers the exact stack and inserts only a validated PR URL", async () => {
		identity();
		const pi = extension(true, async () => "Run batch once", cwd);
		const url = "https://github.com/org/repo/pull/23";
		pi.exec
			.mockResolvedValueOnce(ok)
			.mockResolvedValueOnce({ ...ok, stdout: url + "\n" });
		const result = await pi.invoke("request_host_command", batch);
		assert.notEqual(result.isError, true, result.content[0].text);
		assert.equal(pi.prompts.length, 1);
		for (const line of [batch.command, ...batch.thenCommands])
			assert.ok(pi.prompts[0].message.includes(line));
		assert.deepEqual(
			pi.exec.mock.calls.map((call) => call[1]),
			[
				["push", "-u", "origin", "feature"],
				["pr", "create", "-R", "org/repo", "--draft", "--title", "New layer"],
				["stack", "link", "21", "22", url],
			],
		);
		assert.match(result.content[0].text, /pull\/23/);
	});
	test("preflights the entire batch and stops on a failed or stale step", async () => {
		for (const scenario of [
			"syntax",
			"failed",
			"changed",
			"url",
			"injected",
			"denied",
		]) {
			identity();
			const pi = extension(
				true,
				async () => (scenario === "denied" ? "Deny" : "Run batch once"),
				cwd,
			);
			pi.exec
				.mockImplementationOnce(async () => {
					if (scenario === "changed") identity("b".repeat(40));
					return scenario === "failed"
						? { ...ok, code: 1, stderr: "push rejected" }
						: ok;
				})
				.mockResolvedValueOnce({
					...ok,
					stdout:
						scenario === "url"
							? "https://github.com/org/other/pull/23"
							: "https://github.com/org/repo/pull/23 --open",
				});
			const result = await pi.invoke(
				"request_host_command",
				scenario === "syntax"
					? { ...batch, thenCommands: ["git status && gh pr create"] }
					: batch,
			);
			assert.equal(result.isError, true, scenario);
			assert.equal(
				pi.exec.mock.calls.length,
				["syntax", "denied"].includes(scenario)
					? 0
					: ["url", "injected"].includes(scenario)
						? 2
						: 1,
				scenario,
			);
			if (scenario === "syntax") assert.equal(pi.prompts.length, 0);
			if (scenario === "failed")
				assert.match(result.content[0].text, /push rejected/);
		}
	});
	test("individual review can stop the remaining batch", async () => {
		identity();
		const answers = ["Review individually", "Run on host once", "Deny"];
		const pi = extension(true, async () => answers.shift() ?? "Deny", cwd);
		const result = await pi.invoke("request_host_command", batch);
		assert.equal(result.isError, true);
		assert.equal(pi.exec.mock.calls.length, 1);
		assert.equal(pi.prompts[0].options[0], "Deny");
		assert.equal(pi.prompts[1].options[0], "Run on host once");
		assert.match(result.content[0].text, /host fixture output/);
	});
	test("concurrent GitHub reads share a grant but writes, other repositories and unsafe flags cannot", async () => {
		identity();
		const grant = "Allow GitHub reads for org/repo this session";
		let choice = grant;
		const pi = extension(true, async () => choice, cwd);
		const run = (command: string) =>
			pi.invoke("request_host_command", { command, reason: "Inspect review" });
		const results = await Promise.all(
			[
				"gh pr view 12 -R org/repo --comments",
				"gh pr checks 12 --repo org/repo --json name,state",
				"gh pr diff 12 -R org/repo --name-only",
				"gh run view 123 -R org/repo --log-failed",
				"gh pr list -R org/repo",
			].map(run),
		);
		for (const result of results)
			assert.notEqual(result.isError, true, result.content[0].text);
		assert.equal(pi.prompts.length, 1);
		assert.deepEqual(pi.prompts[0].options, [
			"Run on host once",
			"Deny",
			grant,
			"Show details",
		]);
		choice = "Deny";
		for (const command of [
			"gh pr create -R org/repo",
			"gh api repos/org/repo",
			"gh pr view 12 -R org/other",
			"gh pr view 12",
			"gh pr view 12 -R org/repo --web",
			"gh pr view 12 -R org/repo --repo=x/y",
			"gh pr view 12 -R org/repo --template bad",
			"gh pr view https://github.com/x/y/pull/7 -R org/repo",
			"gh pr view 12 -R org/repo --unknown",
			"gh pr checks 1 -R org/repo --watch",
		]) {
			assert.equal((await run(command)).isError, true, command);
			assert.ok(!pi.prompts.at(-1)?.options.includes(grant), command);
		}
		fs.renameSync(path.join(bin, "git"), path.join(bin, "gh"));
		assert.equal((await run("gh pr view 12 -R org/repo")).isError, true);
		assert.equal(pi.exec.mock.calls.length, 5);
	});
	test("a batch cannot mix checkout revisions when collecting the commands", async () => {
		identity("b".repeat(40));
		const dir = { directory: cwd, device: 1n, inode: 2n };
		vi.mocked(checkoutIdentity).mockReturnValueOnce({
			head: "a".repeat(40),
			working: dir,
			checkout: dir,
		});
		const pi = extension(true, async () => "Run batch once", cwd);
		const result = await pi.invoke("request_host_command", batch);
		assert.equal(result.isError, true);
		assert.equal(pi.prompts.length, 0);
		assert.equal(pi.exec.mock.calls.length, 0);
	});
	test("session grants never survive shutdown or authorize a batch", async () => {
		identity();
		let choice = "Allow GitHub reads for org/repo this session";
		const pi = extension(true, async () => choice, cwd);
		const input = { ...request, command: "gh pr view 12 -R org/repo" };
		await pi.invoke("request_host_command", input);
		choice = "Deny";
		await pi.invoke("request_host_command", {
			...input,
			thenCommands: [request.command],
		});
		await pi.shutdown("quit");
		await pi.invoke("request_host_command", input);
		assert.equal(pi.prompts.length, 3);
		assert.equal(pi.exec.mock.calls.length, 1);
	});
	test("rejects implicit shells, substitutions and misleading prompts", async () => {
		identity();
		const pi = extension(true, async () => "Run on host once", cwd);
		for (const command of [
			"git status && git push",
			"git push $(echo origin)",
			"git status >log",
			"git push\nwhoami",
			"git push '\\u001b'",
			"gh pr 'bad\u202e'",
		]) {
			assert.equal(
				(await pi.invoke("request_host_command", { ...request, command }))
					.isError,
				true,
			);
		}
		assert.equal(pi.prompts.length, 0);
		assert.equal(pi.exec.mock.calls.length, 0);
	});
});

test.skipIf(process.platform !== "darwin").each([undefined, "0"])(
	"macOS sandbox fails closed without a Git checkout (former setting: %s)",
	async (formerSetting) => {
		useNativePolicy();
		vi.stubEnv("PI_PROJECT_SANDBOX", formerSetting);
		const pi = extension(false, undefined, project(["Bash(*)"]));
		const results = [
			await pi.invoke("bash", { command: "echo must-not-run" }),
			await pi.tool("start", {
				name: "default-no-checkout",
				command: "echo must-not-run",
			}),
		];
		for (const result of results) {
			assert.equal(result.isError, true);
			assert.match(
				result.content[0].text,
				/requires (?:a Git checkout|macOS Seatbelt)/,
			);
			assert.doesNotMatch(result.content[0].text, /must-not-run/);
		}
	},
);

test.runIf(process.platform === "linux")(
	"Linux uses the existing approval gate without requiring Seatbelt or a Git checkout",
	async () => {
		useNativePolicy();
		const pi = extension(false, undefined, project([], ["Bash(echo denied)"]));
		const denied = await pi.tool("start", {
			name: "denied-linux",
			command: "echo denied",
		});
		assert.equal(denied.isError, true);
		assert.match(denied.content[0].text, /deny rule/);
		const allowed = await pi.tool("start", {
			name: "allowed-linux",
			command: "echo ready",
		});
		assert.notEqual(allowed.isError, true, allowed.content[0].text);
		assert.match(
			(await pi.tool("wait", { name: "allowed-linux" })).content[0].text,
			/exited \(0\)/,
		);
		assert.deepEqual(pi.prompts, []);
	},
);

async function until(check: () => Promise<boolean>, timeout = 3000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		if (await check()) return;
		await delay(25);
	}
	assert.fail("Timed out waiting for background output");
}

describe.skipIf(process.platform !== "darwin")(
	"in-place project sandbox",
	() => {
		beforeEach(useNativePolicy);

		function checkout() {
			const root = project([], ["Bash(node forbidden.cjs)"]);
			execFileSync("/usr/bin/git", ["init", "--quiet", root]);
			const cwd = path.join(root, "packages", "fixture");
			fs.mkdirSync(cwd, { recursive: true });
			const outside = path.join(project(), "outside.txt");
			fs.writeFileSync(outside, "outside");
			fs.writeFileSync(path.join(root, ".env"), "TOKEN=not-a-real-secret");
			fs.writeFileSync(path.join(root, "source.txt"), "source");
			fs.symlinkSync(outside, path.join(root, "outside-link"));
			fs.writeFileSync(
				path.join(cwd, "probe.cjs"),
				`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(__dirname));
assert.equal(fs.readFileSync('../../source.txt', 'utf8'), 'source');
fs.writeFileSync(path.join(process.env.TMPDIR, 'test-output'), 'built');
fs.writeFileSync('../../generated.txt', 'built');
assert.equal(fs.readFileSync('../../generated.txt', 'utf8'), 'built');
assert.throws(() => fs.linkSync(${JSON.stringify(outside)}, path.join(process.env.TMPDIR, 'source-hardlink')), { code: 'EPERM' });
assert.throws(() => fs.writeFileSync('../../.git/config', 'modified'), { code: 'EPERM' });
assert.throws(() => fs.writeFileSync('../../.pi/permissions.json', 'modified'), { code: 'EPERM' });
assert.throws(() => fs.readFileSync('../../.env'), { code: 'EPERM' });
assert.equal(fs.readFileSync('../../outside-link', 'utf8'), 'outside');
assert.throws(() => fs.writeFileSync('../../outside-link', 'modified'), { code: 'EPERM' });
assert.throws(() => fs.writeFileSync('../../.env', 'modified'), { code: 'EPERM' });
assert.throws(() => fs.writeFileSync(${JSON.stringify(outside)}, 'modified'), { code: 'EPERM' });
assert.equal(process.env.GH_TOKEN, undefined);
assert.equal(process.env.SSH_AUTH_SOCK, undefined);
net.createConnection(1, '127.0.0.1').on('error', error => {
  assert.equal(error.code, 'EPERM');
  console.log('probe passed');
});
`,
			);
			return {
				cwd,
				root,
				outside,
				command: `${JSON.stringify(process.execPath)} probe.cjs`,
			};
		}

		function git(cwd: string, ...args: string[]): string {
			return execFileSync(
				"/usr/bin/git",
				["-c", "core.hooksPath=/dev/null", ...args],
				{
					cwd,
					encoding: "utf8",
					env: {
						...process.env,
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_CONFIG_NOSYSTEM: "1",
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
		}

		function committedCheckout() {
			const fixture = checkout();
			const tracked = "visible source.txt";
			fs.writeFileSync(
				path.join(fixture.cwd, tracked),
				"original fixture line\n",
			);
			git(fixture.cwd, "add", "--", tracked);
			git(
				fixture.root,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"commit",
				"-qm",
				"fixture commit",
			);
			fs.writeFileSync(
				path.join(fixture.cwd, tracked),
				"changed fixture line\n",
			);
			return { ...fixture, tracked };
		}

		test("standalone Git inspection respects the shared repository exclude file", async () => {
			const { root, cwd } = committedCheckout();
			const linked = path.join(project(), "linked");
			git(root, "worktree", "add", "--detach", linked, "HEAD");
			const exclude = path.join(root, ".git", "info", "exclude");
			fs.mkdirSync(path.dirname(exclude), { recursive: true });
			fs.writeFileSync(exclude, "local-only.txt\n");
			for (const directory of [cwd, linked]) {
				fs.writeFileSync(path.join(directory, "local-only.txt"), "hidden");
				fs.writeFileSync(path.join(directory, "visible.txt"), "shown");
				const pi = extension(false, undefined, directory);
				for (const command of [
					"git status --short",
					"git ls-files --others --exclude-standard",
				]) {
					const result = await pi.invoke("bash", { command });
					assert.match(result.content[0].text, /visible\.txt/);
					assert.doesNotMatch(result.content[0].text, /local-only/);
				}
				assert.equal(
					(await pi.invoke("bash", { command: `cat '${exclude}'` })).isError,
					true,
				);
			}
		});

		test("Pi's Code Mode dispatcher applies the Bash override, file path rewrite and deny rules", async () => {
			const { cwd } = checkout();
			const agentDir = project();
			const alias = path.join(cwd, "read-link");
			fs.symlinkSync("../../source.txt", alias);
			const settingsManager = SettingsManager.inMemory();
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					permissionsExtension,
					createCodemodeExtension({ models: false }),
					(pi) => {
						// Only the canonical path remains readable after the permission hook.
						pi.on("tool_call", async (event) => {
							if (event.toolName === "read")
								fs.renameSync(alias, alias + ".moved");
						});
					},
				],
			});
			await resourceLoader.reload();
			const sessionManager = SessionManager.inMemory(cwd);
			const args = {
				code: `
text(await tools.bash({command:"printenv PI_SANDBOX_SCRATCH"}));
text(await tools.read({path:"read-link"}));
try { await tools.bash({command:"node forbidden.cjs"}); } catch (error) {text(String(error));}
`,
			};
			sessionManager.appendMessage({
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "fixture",
				content: [
					{
						type: "toolCall",
						id: "integration",
						name: "codemode",
						arguments: args,
					},
				],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settingsManager,
				resourceLoader,
				sessionManager,
				tools: ["codemode", "bash", "read"],
			});
			try {
				await session.bindExtensions({});
				const tool = session.agent.state.tools.find(
					(tool) => tool.name === "codemode",
				);
				assert.ok(tool);
				const result = await tool.execute("integration", args);
				const output = JSON.stringify(result.content);
				assert.ok(fs.existsSync(alias + ".moved"), output);
				assert.match(output, /pi-project-sandbox-/);
				assert.match(output, /source/);
				assert.match(output, /deny rule/i);
			} finally {
				session.dispose();
			}
		});

		test("Git inspection works by default directly and through Code Mode without refreshing the index", async () => {
			const { root, cwd, tracked } = committedCheckout();
			const index = path.join(root, ".git", "index");
			const before = fs.readFileSync(index);
			const pi = extension(false, undefined, cwd);
			for (const [command, expected, parent] of [
				["git status --short", /visible source/, undefined],
				[
					`git --no-pager diff -- '${tracked}'`,
					/changed fixture line/,
					"codemode-call",
				],
				["git log -1 --oneline", /fixture commit/, "codemode-call"],
				["git log -1 --format='%h %s'", /fixture commit/, "codemode-call"],
				["git show --stat HEAD", /visible source/, undefined],
				["git ls-files", /visible source/, "codemode-call"],
				[
					"git -C ../.. rev-parse --show-toplevel",
					/background-permissions-/,
					undefined,
				],
			] as const) {
				const result = await pi.invoke("bash", { command }, parent);
				assert.notEqual(
					result.isError,
					true,
					`${command}: ${result.content[0].text}`,
				);
				assert.match(result.content[0].text, expected);
			}
			assert.deepEqual(fs.readFileSync(index), before);
			assert.deepEqual(pi.prompts, []);
		});

		test("linked worktree inspection borrows only its own Git metadata without giving scripts access", async () => {
			const { root, tracked } = committedCheckout();
			const linked = path.join(project(), "linked");
			git(root, "worktree", "add", "--detach", linked);
			const cwd = path.join(linked, "packages", "fixture");
			const metadata = git(cwd, "rev-parse", "--absolute-git-dir").trim();
			const index = path.join(metadata, "index");
			const before = fs.readFileSync(index);
			const pi = extension(false, undefined, cwd);
			const result = await pi.invoke(
				"bash",
				{ command: "git log -1 --oneline" },
				"codemode-call",
			);
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.match(result.content[0].text, /fixture commit/);
			fs.writeFileSync(path.join(cwd, tracked), "linked fixture change\n");
			const diff = await pi.invoke("bash", {
				command: `git diff -- '${tracked}'`,
			});
			assert.notEqual(diff.isError, true, diff.content[0].text);
			assert.match(diff.content[0].text, /linked fixture change/);
			await assert.rejects(
				pi.invoke("bash", { command: `git -C '${root}' log -1 --oneline` }),
				/current checkout/,
			);
			const metadataRead = await pi.invoke("bash", {
				command: `cat '${index}'`,
			});
			assert.equal(metadataRead.isError, true);
			assert.deepEqual(fs.readFileSync(index), before);
		});

		test("the Git metadata grant does not run diff helpers or apply to writes and compound shells", async () => {
			const { root, cwd, tracked } = committedCheckout();
			const helper = path.join(cwd, "diff-helper");
			fs.writeFileSync(helper, "#!/bin/sh\necho fixture-driver-ran\n", {
				mode: 0o700,
			});
			git(root, "config", "diff.external", helper);
			const pi = extension(true, async () => "Yes", cwd);
			const diff = await pi.invoke("bash", {
				command: `git diff -- '${tracked}'`,
			});
			assert.notEqual(diff.isError, true, diff.content[0].text);
			assert.match(diff.content[0].text, /changed fixture line/);
			assert.doesNotMatch(diff.content[0].text, /fixture-driver-ran/);
			fs.writeFileSync(path.join(cwd, ".NPMRC"), "TOKEN=not-a-real-secret");
			for (const filename of [
				"../../.git/config",
				"../../.pi/permissions.json",
				".NPMRC",
			]) {
				const metadataRead = await pi.invoke("bash", {
					command: `cat '${filename}'`,
				});
				assert.equal(metadataRead.isError, true, filename);
				assert.doesNotMatch(metadataRead.content[0].text, /not-a-real-secret/);
			}
			const externalDiff = await pi.invoke("bash", {
				command: "git diff --ext-diff",
			});
			assert.doesNotMatch(
				externalDiff.content[0].text,
				/fixture-driver-ran|changed fixture line/,
			);
			for (const command of [
				"git status | cat '../../.git/config'",
				"git add -- 'visible source.txt'",
				"git config --local sandbox.fixture modified",
			]) {
				const result = await pi.invoke("bash", { command }, "codemode-call");
				assert.equal(result.isError, true, command);
				assert.doesNotMatch(result.content[0].text, /fixture-driver-ran/);
			}
			assert.equal(git(root, "diff", "--cached", "--name-only"), "");
		});

		test("rg searches project source and ordinary external files but not secrets", async ({
			skip,
		}) => {
			try {
				execFileSync("rg", ["--version"], { stdio: "ignore" });
			} catch {
				skip(true, "ripgrep is not installed");
				return;
			}
			const { cwd, outside } = checkout();
			const pi = extension(false, undefined, cwd);
			const found = await pi.invoke(
				"bash",
				{ command: "rg source ../../source.txt" },
				"codemode-call",
			);
			assert.notEqual(found.isError, true, found.content[0].text);
			assert.match(found.content[0].text, /source/);
			const external = await pi.invoke("bash", {
				command: `rg outside '${outside}'`,
			});
			assert.notEqual(external.isError, true, external.content[0].text);
			assert.match(external.content[0].text, /outside/);
			for (const command of ["rg TOKEN ../../.env"]) {
				const result = await pi.invoke("bash", { command });
				assert.equal(result.isError, true);
				assert.doesNotMatch(
					result.content[0].text,
					/not-a-real-secret|outside.txt:outside/,
				);
			}
		});

		test.for([
			["make", "Makefile"],
			["just", "justfile"],
		])(
			"a %s recipe can write project and scratch output but its child stays offline",
			async ([runner, file], { skip }) => {
				try {
					execFileSync(runner, ["--version"], { stdio: "ignore" });
				} catch {
					skip(true, `${runner} is not installed`);
					return;
				}
				const { cwd, command } = checkout();
				fs.writeFileSync(path.join(cwd, file), `test:\n\t${command}\n`);
				const result = await extension(false, undefined, cwd).invoke("bash", {
					command: `${runner} test`,
				});
				assert.notEqual(result.isError, true, result.content[0].text);
				assert.match(result.content[0].text, /probe passed/);
			},
		);

		test("sandboxed Bash advertises how to write build outputs without changing source", () => {
			const { cwd } = checkout();
			const tool = extension(false, undefined, cwd).guidance("bash");
			assert.match(tool.guidelines.join(" "), /PI_SANDBOX_SCRATCH/);
			assert.match(tool.guidelines.join(" "), /offline/);
		});

		test("npm test can execute a package script with checkout writes but no network", async ({
			skip,
		}) => {
			try {
				execFileSync("npm", ["--version"], { stdio: "ignore" });
			} catch {
				skip(true, "npm is not installed");
				return;
			}
			const { cwd } = checkout();
			fs.writeFileSync(
				path.join(cwd, "package.json"),
				JSON.stringify({ scripts: { test: "node probe.cjs" } }),
			);
			const result = await extension(false, undefined, cwd).invoke(
				"bash",
				{ command: "npm test" },
				"codemode-call",
			);
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.match(result.content[0].text, /probe passed/);
		});

		test.each([undefined, "codemode-call"])(
			"enforces the same disk, network and credential restrictions for Bash (parent: %s)",
			async (parent) => {
				vi.stubEnv("GH_TOKEN", "test-fake-token");
				vi.stubEnv("SSH_AUTH_SOCK", "/tmp/test-fake-agent");
				const { cwd, root, outside, command } = checkout();
				const pi = extension(false, undefined, cwd);
				const result = await pi.invoke("bash", { command }, parent);
				assert.match(result.content[0].text, /probe passed/);
				assert.notEqual(result.isError, true);
				assert.equal(
					fs.readFileSync(path.join(root, "source.txt"), "utf8"),
					"source",
				);
				assert.equal(fs.readFileSync(outside, "utf8"), "outside");
				assert.deepEqual(pi.prompts, []);
			},
		);

		test("a native Swift compile writes its binary and module cache to scratch", async ({
			skip,
		}) => {
			let compiler: string;
			let sdk: string;
			try {
				compiler = execFileSync("/usr/bin/xcrun", ["--find", "swiftc"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
				sdk = execFileSync(
					"/usr/bin/xcrun",
					["--sdk", "macosx", "--show-sdk-path"],
					{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
				).trim();
			} catch {
				skip(true, "Swift compiler or macOS SDK is not installed");
				return;
			}
			const { cwd, command } = checkout();
			fs.writeFileSync(
				path.join(cwd, "hello.swift"),
				'print("Swift compiled in place")\n',
			);
			fs.writeFileSync(
				path.join(cwd, "probe.cjs"),
				`
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const scratch = process.env.PI_SANDBOX_SCRATCH;
const binary = path.join(scratch, 'hello');
execFileSync(${JSON.stringify(compiler)}, ['-sdk', ${JSON.stringify(sdk)}, '-module-cache-path', path.join(scratch, 'modules'), 'hello.swift', '-o', binary], { stdio: 'inherit' });
execFileSync(binary, [], { stdio: 'inherit' });
`,
			);
			const result = await extension(false, undefined, cwd).invoke("bash", {
				command,
				timeout: 15,
			});
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.match(result.content[0].text, /Swift compiled in place/);
		}, 20_000);

		test("a user-selected toolchain on PATH is readable but not writable", async () => {
			const { cwd } = checkout();
			const install = path.join(project(), "toolchain");
			const bin = path.join(install, "bin");
			fs.mkdirSync(bin, { recursive: true });
			const executable = path.join(bin, "fixture-build-tool");
			fs.writeFileSync(executable, "#!/bin/sh\necho custom-toolchain-ran\n", {
				mode: 0o700,
			});
			const sibling = path.join(path.dirname(install), "private.txt");
			fs.writeFileSync(sibling, "outside toolchain");
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			const pi = extension(false, undefined, cwd);
			const result = await pi.invoke("bash", { command: "fixture-build-tool" });
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.match(result.content[0].text, /custom-toolchain-ran/);
			fs.writeFileSync(
				path.join(cwd, "toolchain-probe.cjs"),
				`
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.throws(() => fs.writeFileSync(${JSON.stringify(executable)}, 'no'), { code: 'EPERM' });
assert.equal(fs.readFileSync(${JSON.stringify(sibling)}, 'utf8'), 'outside toolchain');
console.log('toolchain remains read-only');
`,
			);
			const probe = await pi.invoke("bash", {
				command: `${JSON.stringify(process.execPath)} toolchain-probe.cjs`,
			});
			assert.notEqual(probe.isError, true, probe.content[0].text);
			assert.match(probe.content[0].text, /toolchain remains read-only/);
		});

		test("sensitive paths stay private through shell and file aliases", async () => {
			const { cwd, outside } = checkout();
			const pi = extension(false, undefined, cwd);
			const files = [
				".SSH/key",
				"opt/homebrew/etc/service.conf",
				"opt/homebrew/var/service/data",
				"usr/local/etc/service.conf",
				"usr/local/var/service/data",
				".aws/config",
				".azure/token",
				".config/gcloud/token",
				".gnupg/key",
				".kube/config",
				".docker/config.json",
				".config/gh/hosts.yml",
				"Library/Keychains/login.keychain-db",
				"Library/Application Support/Google/Chrome/Default/Cookies",
				"Library/Safari/History.db",
				".pi/agent/sessions/log",
				".env.local",
				".git-credentials",
			];
			for (const [i, name] of files.entries()) {
				const file = path.join(path.dirname(outside), name);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "private");
				fs.symlinkSync(file, path.join(cwd, "alias" + i));
				assert.equal(
					(await pi.invoke("read", { path: "alias" + i })).isError,
					true,
					name,
				);
			}
			fs.writeFileSync(
				path.join(cwd, "private.cjs"),
				`
const fs = require("node:fs");
const assert = require("node:assert/strict");
for(let i=0;i<${files.length};i++)assert.throws(()=>fs.readFileSync("alias"+i), {code:"EPERM"});
`,
			);
			const result = await pi.invoke("bash", { command: "node private.cjs" });
			assert.notEqual(result.isError, true, result.content[0].text);
		});

		function outputRequest() {
			const { cwd, outside, root } = checkout();
			const directory = fs.realpathSync(
				fs.mkdtempSync(path.join(path.dirname(outside), "build-")),
			);
			const artifact = path.join(directory, "artifact");
			const command = "node export.cjs";
			fs.writeFileSync(
				path.join(cwd, "export.cjs"),
				`
const fs = require("node:fs");
const assert = require("node:assert/strict");
fs.writeFileSync(${JSON.stringify(artifact)}, "built");
assert.throws(()=>fs.writeFileSync(${JSON.stringify(outside)}, "bad"),{code:"EPERM"});
assert.throws(()=>fs.writeFileSync(${JSON.stringify(path.join(directory, ".env"))}, "bad"),{code:"EPERM"});
assert.throws(()=>fs.readFileSync("../../.git/config"),{code:"EPERM"});
require("node:net").createConnection(1,"127.0.0.1").on("error", error => assert.equal(error.code,"EPERM"));
`,
			);
			return {
				cwd,
				root,
				directory,
				artifact,
				command,
				extraWrite: { directory, reason: "Export the packaged build" },
			};
		}

		test("one explicit approval grants only this Bash invocation external output", async () => {
			const { cwd, directory, artifact, command, extraWrite } = outputRequest();
			const pi = extension(true, async () => "Allow once", cwd);
			const result = await pi.invoke(
				"bash",
				{ command, extraWrite },
				"codemode-call",
			);
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.equal(fs.readFileSync(artifact, "utf8"), "built");
			assert.equal(pi.prompts.length, 1);
			for (const field of [
				command,
				fs.realpathSync(cwd),
				directory,
				extraWrite.reason,
			])
				assert.ok(pi.prompts[0].message.includes(field), field);
			assert.deepEqual(pi.prompts[0].options, ["Allow once", "Deny"]);
			const retry = await pi.invoke("bash", { command });
			assert.equal(retry.isError, true);
			assert.match(retry.content[0].text, /EPERM/);
			assert.equal(pi.prompts.length, 1);
		});

		test("output grants fail closed on denial, headless runs and explicit rules", async () => {
			const { cwd, command, extraWrite, artifact } = outputRequest();
			const headless = extension(false, undefined, cwd);
			const pi = extension(true, async () => "Deny", cwd);
			assert.match(
				(await headless.invoke("bash", { command, extraWrite })).content[0]
					.text,
				/no UI/i,
			);
			assert.equal(
				(await pi.invoke("bash", { command, extraWrite })).isError,
				true,
			);
			assert.equal(pi.prompts.length, 1);
			assert.match(
				(await pi.invoke("bash", { command: "node forbidden.cjs", extraWrite }))
					.content[0].text,
				/deny rule/,
			);
			assert.equal(pi.prompts.length, 1);
			assert.equal(fs.existsSync(artifact), false);
		});

		test("rejects broad, protected and occupied output paths before prompting", async () => {
			const { cwd, root, command, extraWrite } = outputRequest();
			const pi = extension(true, async () => "Allow once", cwd);
			const hidden = path.join(path.dirname(extraWrite.directory), ".ssh");
			fs.mkdirSync(hidden);
			const alias = path.join(cwd, "output");
			fs.symlinkSync(hidden, alias);
			for (const directory of [
				"/",
				os.homedir(),
				root,
				"relative",
				hidden,
				alias,
				path.dirname(hidden),
			]) {
				const result = await pi.invoke("bash", {
					command,
					extraWrite: { ...extraWrite, directory },
				});
				assert.equal(result.isError, true, directory);
			}
			assert.deepEqual(pi.prompts, []);
		});

		test.each(["revision", "deny rule", "session"])(
			"rechecks %s before starting an approved command",
			async (change) => {
				const { cwd, root, command, extraWrite, artifact } = outputRequest();
				const pi = extension(
					true,
					async () => {
						if (change === "revision")
							git(
								root,
								"-c",
								"user.name=Fixture",
								"-c",
								"user.email=fixture@example.invalid",
								"commit",
								"--allow-empty",
								"-qm",
								"new head",
							);
						else if (change === "deny rule")
							fs.writeFileSync(
								path.join(root, ".pi", "permissions.local.json"),
								JSON.stringify({ permissions: { deny: [`Bash(${command})`] } }),
							);
						else await pi.shutdown("quit");
						return "Allow once";
					},
					cwd,
				);
				const result = await pi.invoke("bash", { command, extraWrite });
				assert.equal(result.isError, true);
				assert.match(result.content[0].text, /changed|deny rule/i);
				assert.equal(fs.existsSync(artifact), false);
			},
		);

		test("a replaced output directory invalidates a pending approval", async () => {
			const { cwd, command, directory, extraWrite, artifact } = outputRequest();
			const pi = extension(
				true,
				async () => {
					fs.renameSync(directory, directory + "-old");
					fs.mkdirSync(directory);
					return "Allow once";
				},
				cwd,
			);
			const result = await pi.invoke("bash", { command, extraWrite });
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /changed/i);
			assert.equal(fs.existsSync(artifact), false);
		});

		test("session reads require fresh consent and only share visible text from the requested ID", async () => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "session-read-"));
			temporaryDirectories.push(cwd);
			const agentDir = path.join(cwd, "agent");
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			const sessions = path.join(agentDir, "sessions", "--other-project--");
			fs.mkdirSync(sessions, { recursive: true });
			const sessionId = "12345678-1234-4321-8123-123456789abc";
			const file = path.join(sessions, `2026-01-01_${sessionId}.jsonl`);
			fs.writeFileSync(
				file,
				[
					{ type: "session", version: 3, id: sessionId, cwd },
					{
						type: "message",
						message: { role: "user", content: "private prompt" },
					},
					{
						type: "message",
						message: {
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "never-share" },
								{
									type: "text",
									text: "visible reply",
									textSignature: "never-share",
								},
								{
									type: "toolCall",
									name: "bash",
									arguments: { command: "git status" },
								},
							],
						},
					},
					{
						type: "message",
						message: {
							role: "bashExecution",
							excludeFromContext: true,
							command: "never-share",
							output: "never-share",
						},
					},
					{ type: "custom", data: "never-share" },
					{
						type: "message",
						message: { role: "user", content: "x".repeat(26000) },
					},
					{
						type: "message",
						message: {
							role: "toolResult",
							toolName: "bash",
							isError: true,
							content: [{ type: "text", text: "EPERM: private filename" }],
						},
					},
					{
						type: "message",
						message: {
							role: "bashExecution",
							command: "private command",
							output: "fatal: error reading .git",
							exitCode: 128,
						},
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
			const denied = extension(true, async () => "Deny", cwd);
			assert.equal(
				(await denied.invoke("read_session", { sessionId })).isError,
				true,
			);
			assert.equal(denied.prompts.length, 1);
			assert.ok(denied.prompts[0].message.includes(sessionId));
			const noUI = extension(false, undefined, cwd);
			assert.equal(
				(await noUI.invoke("read_session", { sessionId })).isError,
				true,
			);
			const pi = extension(true, async () => "Allow once", cwd);
			assert.equal(
				(await pi.invoke("read_session", { sessionId: "../auth.json" }))
					.isError,
				true,
			);
			assert.equal(pi.prompts.length, 0);
			const result = await pi.invoke("read_session", { sessionId });
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.match(result.content[0].text, /EPERM/);
			assert.match(result.content[0].text, /128/);
			assert.match(result.content[0].text, /private filename/);
			assert.match(result.content[0].text, /private command/);
			assert.doesNotMatch(result.content[0].text, /private prompt|never-share/);
			assert.match(pi.prompts[0].message, /conversation/i);
			const earlier = await pi.invoke("read_session", {
				sessionId,
				offset: 20000,
			});
			assert.match(earlier.content[0].text, /private prompt/);
			assert.match(earlier.content[0].text, /visible reply/);
			assert.match(earlier.content[0].text, /git status/);
			assert.doesNotMatch(earlier.content[0].text, /never-share/);
			assert.equal(pi.prompts.length, 2);
			assert.equal(
				(await pi.invoke("read_session", { sessionId, offset: -1 })).isError,
				true,
			);
			const changed = extension(
				true,
				async () => {
					await changed.shutdown("quit");
					return "Allow once";
				},
				cwd,
			);
			assert.equal(
				(await changed.invoke("read_session", { sessionId })).isError,
				true,
			);
			fs.writeFileSync(file, JSON.stringify({ type: "session", id: "wrong" }));
			assert.equal(
				(await pi.invoke("read_session", { sessionId })).isError,
				true,
			);
			fs.renameSync(file, file + ".other");
			fs.symlinkSync(file + ".other", file);
			assert.equal(
				(await pi.invoke("read_session", { sessionId })).isError,
				true,
			);
			assert.equal(pi.prompts.length, 4);
		});

		test("read-only profile prevents subprocess writes to the checkout while preserving scratch", async () => {
			const { cwd } = checkout();
			const agentDir = project();
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			fs.writeFileSync(
				path.join(agentDir, "execution-policy.json"),
				JSON.stringify({ profile: "read-only" }),
			);
			fs.writeFileSync(
				path.join(cwd, "readonly.cjs"),
				`
const fs=require("node:fs");
require("node:assert/strict").throws(()=>fs.writeFileSync("out","data"),{code:"EPERM"});
fs.writeFileSync(process.env.PI_SANDBOX_SCRATCH+"/out","data");
`,
			);
			const result = await extension(false, undefined, cwd).invoke("bash", {
				command: "node readonly.cjs",
			});
			assert.notEqual(result.isError, true, result.content[0].text);
		});
		test("host command requests honor explicit denies before and after the prompt", async () => {
			const { cwd, root } = committedCheckout();
			fs.writeFileSync(
				path.join(root, ".pi", "permissions.json"),
				JSON.stringify({
					permissions: {
						allow: ["Bash(*)"],
						deny: ["Bash(git push origin blocked)"],
					},
				}),
			);
			const pi = extension(
				true,
				async () => {
					fs.writeFileSync(
						path.join(root, ".pi", "permissions.local.json"),
						JSON.stringify({ permissions: { deny: ["Bash(git push *)"] } }),
					);
					return "Run on host once";
				},
				cwd,
			);
			const deniedBatch = await pi.invoke("request_host_command", {
				command: "git status",
				thenCommands: ["git push origin blocked"],
				reason: "Check every step before starting",
			});
			assert.match(deniedBatch.content[0].text, /deny rule/i);
			assert.equal(pi.prompts.length, 0);
			for (const command of [
				"git push origin blocked",
				"git push origin feature",
			]) {
				const result = await pi.invoke("request_host_command", {
					command,
					reason: "test deny",
				});
				assert.match(result.content[0].text, /deny rule/i);
			}
			assert.equal(pi.prompts.length, 1);
			assert.equal(pi.exec.mock.calls.length, 0);
		});

		test("nested background start and restart stay sandboxed", async () => {
			const { cwd, command } = checkout();
			const pi = extension(false, undefined, cwd);
			const name = "sandbox-probe";
			for (const action of ["start", "restart"]) {
				const started = await pi.tool(
					action,
					{ name, command },
					"codemode-call",
				);
				assert.notEqual(started.isError, true, started.content[0].text);
				const ended = await pi.tool("wait", { name });
				assert.match(ended.content[0].text, /exited \(0\)/);
			}
			const logs = await pi.tool("logs", { name });
			assert.equal(logs.content[0].text.match(/probe passed/g)?.length, 2);
		});

		test("another checkout cannot discover, read or restart an existing background job", async () => {
			const first = extension(false, undefined, checkout().cwd);
			const second = extension(false, undefined, checkout().cwd);
			const name = "first-checkout-only";
			const started = await first.tool("start", {
				name,
				command: "echo first-checkout-output",
			});
			assert.notEqual(started.isError, true, started.content[0].text);
			await first.tool("wait", { name });
			assert.match(
				(await first.tool("logs", { name })).content[0].text,
				/first-checkout-output/,
			);
			assert.doesNotMatch(
				(await second.tool("list")).content[0].text,
				/first-checkout-only/,
			);
			for (const action of ["logs", "restart", "stop"]) {
				const result = await second.tool(action, { name }, "codemode-call");
				assert.equal(result.isError, true);
				assert.doesNotMatch(result.content[0].text, /first-checkout-output/);
			}
		});

		test("outside Git, even a permissive rule cannot launch Bash or a background job", async () => {
			const pi = extension(false, undefined, project(["Bash(*)"]));
			for (const result of [
				await pi.invoke("bash", { command: "echo must-not-run" }),
				await pi.tool("start", {
					name: "no-repo",
					command: "echo must-not-run",
				}),
			]) {
				assert.equal(result.isError, true);
				assert.match(result.content[0].text, /Git checkout/i);
				assert.doesNotMatch(result.content[0].text, /must-not-run/);
			}
		});

		test("Code Mode reads ordinary external files but edits only project files", async () => {
			const { cwd, outside, root } = checkout();
			const pi = extension(false, undefined, cwd);
			const written = await pi.invoke(
				"write",
				{ path: "source.cjs", content: "local change" },
				"codemode-call",
			);
			assert.notEqual(written.isError, true);
			assert.equal(
				fs.readFileSync(path.join(cwd, "source.cjs"), "utf8"),
				"local change",
			);
			for (const target of [`file://${outside}`, "../../outside-link"]) {
				const read = await pi.invoke("read", { path: target }, "codemode-call");
				assert.notEqual(read.isError, true, read.content[0].text);
				assert.match(read.content[0].text, /outside/);
				const write = await pi.invoke(
					"write",
					{ path: target, content: "changed" },
					"codemode-call",
				);
				assert.equal(write.isError, true);
			}
			for (const target of ["../../.env", "../../.pi/permissions.json"]) {
				const result = await pi.invoke(
					"read",
					{ path: target },
					"codemode-call",
				);
				assert.equal(result.isError, true, target);
				assert.match(result.content[0].text, /Project sandbox blocks/);
			}
			fs.symlinkSync(outside, path.join(root, "file with space"));
			const alias = await pi.invoke(
				"read",
				{ path: "../../file with\u00a0space" },
				"codemode-call",
			);
			assert.equal(alias.isError, true);
		});

		test("destructive utilities do not gain unattended access to project files", async () => {
			const { cwd, root } = checkout();
			fs.writeFileSync(
				path.join(root, ".pi", "permissions.local.json"),
				JSON.stringify({ permissions: { allow: ["Bash(*)"] } }),
			);
			const pi = extension(false, undefined, cwd);
			for (const command of [
				"rm generated.txt",
				"/bin/rm generated.txt",
				"env rm generated.txt",
				"git clean -fd",
			]) {
				const result = await pi.invoke("bash", { command });
				assert.match(result.content[0].text, /no UI/i, command);
			}
		});

		test("an unsupported shell command cannot be remembered or run headlessly", async () => {
			const { cwd } = checkout();
			const command = "echo $(echo must-not-run)";
			const headless = await extension(false, undefined, cwd).invoke("bash", {
				command,
			});
			assert.equal(headless.isError, true);
			assert.match(headless.content[0].text, /no UI/i);
			const interactive = extension(true, async () => "No", cwd);
			await interactive.invoke("bash", { command });
			assert.deepEqual(interactive.prompts[0]?.options, ["Yes", "No"]);
			const compound = await extension(false, undefined, cwd).invoke("bash", {
				command: "echo safe | node unapproved.cjs",
			});
			assert.equal(compound.isError, true);
			assert.match(compound.content[0].text, /no UI/i);
		});

		test("explicit denies still apply and MCP cannot publish through Code Mode", async () => {
			const { cwd, root } = checkout();
			fs.writeFileSync(
				path.join(root, ".pi", "permissions.local.json"),
				JSON.stringify({ permissions: { allow: ["MCP(*)"] } }),
			);
			const pi = extension(false, undefined, cwd);
			const denied = await pi.invoke("bash", { command: "node forbidden.cjs" });
			assert.equal(denied.isError, true);
			assert.match(denied.content[0].text, /deny rule/);
			const mcp = await pi.invoke(
				"mcp__github__create_pull_request",
				{},
				"codemode-call",
			);
			assert.equal(mcp.isError, true);
			assert.match(mcp.content[0].text, /MCP.*sandbox/i);
		});
	},
);

const script = (code: string) =>
	`${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
const idle = script(
	"process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
);

test("agent is guided to use background for long-lived commands", () => {
	const guidance = extension().guidance();
	assert.match(guidance.snippet ?? "", /long-running/);
	assert.match(guidance.guidelines.join(" "), /background.*rather than.*bash/i);
	assert.match(guidance.guidelines.join(" "), /logs.*restart.*stop/i);
});

test("command starts multiple jobs and reads their output independently", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	await pi.command(
		`start worker ${script("process.stderr.write('worker error\\n')")}`,
	);
	await until(
		async () =>
			(await pi.tool("logs", { name: "web" })).content[0]?.text.includes(
				"ready",
			) ?? false,
	);
	await until(
		async () =>
			(await pi.tool("logs", { name: "worker" })).content[0]?.text.includes(
				"worker error",
			) ?? false,
	);
	await until(async () =>
		/worker.*exited/.test((await pi.tool("list")).content[0]?.text ?? ""),
	);
	const result = await pi.tool("list");
	assert.match(result.content[0]?.text ?? "", /web.*running/);
	await pi.command("stop web");
	assert.match((await pi.tool("list")).content[0]?.text ?? "", /web.*stopped/);
});

test("wait blocks until completion and reports the exit code without approval", async () => {
	const pi = extension();
	await pi.command(
		`start worker ${script("const fs = require('node:fs'); setInterval(() => { if (fs.existsSync('release')) { console.log('done'); process.exit(7); } }, 10)")}`,
	);
	const headless = extension(false, async () => "No", pi.ctx.cwd);
	let completed = false;
	const pending = headless.tool("wait", { name: "worker" }).then((result) => {
		completed = true;
		return result;
	});
	await delay(25);
	assert.equal(completed, false);
	fs.writeFileSync(path.join(pi.ctx.cwd, "release"), "");
	const result = await pending;
	assert.equal(result.isError, undefined);
	assert.match(result.content[0].text, /worker.*exited.*7/);
	assert.match(
		(await pi.tool("logs", { name: "worker" })).content[0].text,
		/done/,
	);
	assert.deepEqual(headless.prompts, []);
});

test("logs can resume at a cursor without replaying older output", async () => {
	const pi = extension();
	await pi.command(
		`start worker ${script("console.log('first'); const fs = require('node:fs'); setInterval(() => { if (fs.existsSync('release')) { console.log('second'); process.exitCode = 7; process.exit(); } }, 10)")}`,
	);
	await until(async () =>
		(await pi.tool("logs", { name: "worker" })).content[0].text.includes(
			"first",
		),
	);
	const initial = await pi.tool("logs", { name: "worker", afterCursor: 0 });
	assert.match(initial.content[0].text, /log cursor: 6/i);
	const first = initial.structuredContent;
	assert.ok(first && typeof first === "object" && "cursor" in first);
	assert.equal(first.cursor, 6);
	fs.writeFileSync(path.join(pi.ctx.cwd, "release"), "");
	const done = await pi.tool("wait", { name: "worker" });
	assert.deepEqual(done.structuredContent, {
		job: { name: "worker", status: "exited", exitCode: 7, exitSignal: null },
		timedOut: false,
	});
	const next = await pi.tool("logs", {
		name: "worker",
		afterCursor: first.cursor,
	});
	assert.doesNotMatch(next.content[0].text, /first/);
	assert.deepEqual(next.structuredContent, {
		job: { name: "worker", status: "exited", exitCode: 7, exitSignal: null },
		output: "second\n",
		cursor: 13,
		truncated: false,
	});
	const empty = await pi.tool("logs", { name: "worker", afterCursor: 13 });
	assert.match(empty.content[0].text, /no new output/i);
});

test("logs report when the requested cursor predates retained output", async () => {
	const pi = extension();
	await pi.command(
		`start noisy ${script("process.stdout.write('a'.repeat(70000) + 'end')")}`,
	);
	await pi.tool("wait", { name: "noisy" });
	const result = await pi.tool("logs", { name: "noisy", afterCursor: 0 });
	const data = result.structuredContent;
	assert.ok(data && typeof data === "object" && "output" in data);
	assert.equal(data.truncated, true);
	assert.equal(data.cursor, 70003);
	assert.equal(
		typeof data.output === "string" && data.output.endsWith("end"),
		true,
	);
	assert.match(result.content[0].text, /earlier output.*discarded/i);
});

test("reports the termination signal separately from the exit code", async () => {
	const pi = extension();
	await pi.command("start killed kill -TERM $$");
	const result = await pi.tool("wait", { name: "killed" });
	assert.deepEqual(result.structuredContent, {
		job: {
			name: "killed",
			status: "exited",
			exitCode: null,
			exitSignal: "SIGTERM",
		},
		timedOut: false,
	});
});

test("wait times out without stopping the job and can be retried", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	const result = await pi.tool("wait", { name: "web", timeout: 0.02 });
	assert.equal(result.isError, undefined);
	assert.match(result.content[0].text, /timed out/i);
	assert.deepEqual(result.structuredContent, {
		job: { name: "web", status: "running", exitCode: null, exitSignal: null },
		timedOut: true,
	});
	assert.match((await pi.tool("list")).content[0].text, /web.*running/);
	const pending = pi.tool("wait", { name: "web", timeout: 3 });
	await pi.command("stop web");
	assert.match((await pending).content[0].text, /web.*stopped/);
});

test("wait returns immediately for exited and stopped jobs", async () => {
	const pi = extension();
	await pi.command("start done printf done");
	await until(async () =>
		/done.*exited/.test((await pi.tool("list")).content[0].text),
	);
	assert.match(
		(await pi.tool("wait", { name: "done" })).content[0].text,
		/done.*exited.*0/,
	);
	await pi.command(`start web ${idle}`);
	await pi.command("stop web");
	assert.match(
		(await pi.tool("wait", { name: "web" })).content[0].text,
		/web.*stopped/,
	);
});

test("cancelling a wait leaves the background job running", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	const controller = new AbortController();
	const pending = pi.tool(
		"wait",
		{ name: "web" },
		undefined,
		controller.signal,
	);
	await delay(25);
	controller.abort(new Error("Wait cancelled"));
	const result = await pending;
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Wait cancelled/);
	assert.match((await pi.tool("list")).content[0].text, /web.*running/);
});

test("the bg command accepts a wait timeout in seconds", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	await pi.command("wait web 0.02");
	assert.match(pi.notifications.at(-1) ?? "", /timed out/i);
	assert.match((await pi.tool("list")).content[0].text, /web.*running/);
	await pi.command("wait web invalid");
	assert.match(pi.notifications.at(-1) ?? "", /timeout/i);
});

test("wait rejects missing jobs and invalid timeouts", async () => {
	const pi = extension();
	const missing = await pi.tool("wait", { name: "missing" });
	assert.equal(missing.isError, true);
	assert.match(missing.content[0].text, /Unknown background job/);
	await pi.command(`start web ${idle}`);
	for (const timeout of [
		0,
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		2147484,
	]) {
		const result = await pi.tool("wait", { name: "web", timeout });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /timeout/i);
	}
});

test("listing jobs does not repeat command arguments", async () => {
	const pi = extension();
	await pi.command(
		`start sensitive ${script("process.stdout.write('ok')")} secret-token`,
	);
	const list = (await pi.tool("list")).content[0]?.text ?? "";
	assert.match(list, /sensitive/);
	assert.doesNotMatch(list, /secret-token/);
});

test("restart replaces a running job and retains readable logs", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	await until(
		async () =>
			(await pi.tool("logs", { name: "web" })).content[0]?.text.includes(
				"ready",
			) ?? false,
	);
	await pi.command("restart web");
	await until(
		async () =>
			((await pi.tool("logs", { name: "web" })).content[0]?.text.match(/ready/g)
				?.length ?? 0) === 2,
	);
	assert.match(pi.notifications.at(-1) ?? "", /Restarted web/);
});

test("jobs survive reload and session switches but quit stops them", async () => {
	const first = extension();
	await first.command(
		`start web ${script("console.log(process.pid); setInterval(() => {}, 1000)")}`,
	);
	await until(async () =>
		/\d+/.test(
			(await first.tool("logs", { name: "web" })).content[0]?.text ?? "",
		),
	);
	const pid = Number(
		(await first.tool("logs", { name: "web" })).content[0]?.text.trim(),
	);
	await first.shutdown("reload");
	const second = extension();
	assert.match(
		(await second.tool("list")).content[0]?.text ?? "",
		/web.*running/,
	);
	await second.shutdown("new");
	assert.match(
		(await second.tool("list")).content[0]?.text ?? "",
		/web.*running/,
	);
	await second.shutdown("quit");
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	assert.match(
		(await second.tool("list")).content[0]?.text ?? "",
		/No background jobs/,
	);
});

test("approved agent starts and restarts share jobs with the command", async () => {
	const pi = extension();
	assert.equal(
		(await pi.tool("start", { name: "agent", command: idle })).isError,
		undefined,
	);
	await until(
		async () =>
			(await pi.tool("logs", { name: "agent" })).content[0]?.text.includes(
				"ready",
			) ?? false,
	);
	assert.equal(
		(await pi.tool("restart", { name: "agent" })).isError,
		undefined,
	);
	await pi.command("stop agent");
	assert.match(
		(await pi.tool("list")).content[0]?.text ?? "",
		/agent.*stopped/,
	);
});

test("agent start requires approval and fails closed without UI", async () => {
	const denied = extension(true, async () => "No");
	const refusal = await denied.tool("start", { name: "web", command: idle });
	assert.equal(refusal.isError, true);
	assert.match(
		(await denied.tool("list")).content[0]?.text ?? "",
		/No background jobs/,
	);
	const headless = extension(false);
	const result = await headless.tool("start", { name: "web", command: idle });
	assert.equal(result.isError, true);
	assert.match(
		(await headless.tool("list")).content[0]?.text ?? "",
		/No background jobs/,
	);
});

test("allowlisted background commands start headlessly without prompting", async () => {
	const pi = extension(
		false,
		async () => "No",
		project(["Bash(printf background-ready)"]),
	);
	const result = await pi.tool("start", {
		name: "allowed",
		command: "printf background-ready > output.log",
	});
	assert.equal(result.isError, undefined);
	assert.deepEqual(pi.prompts, []);
	await until(
		async () =>
			fs.existsSync(path.join(pi.ctx.cwd, "output.log")) &&
			fs.readFileSync(path.join(pi.ctx.cwd, "output.log"), "utf8") ===
				"background-ready",
	);
	const finished = await pi.tool("wait", { name: "allowed" });
	assert.match(finished.content[0].text, /exited \(0\)/);
});

test("deny rules block background commands even when normally allowlisted", async () => {
	const pi = extension(true, async () => "Yes", project([], ["Bash(echo *)"]));
	const result = await pi.tool("start", {
		name: "denied",
		command: "echo denied",
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /deny rule/);
	assert.deepEqual(pi.prompts, []);
	assert.match((await pi.tool("list")).content[0].text, /No background jobs/);
});

test("background compound commands use the standard per-stage approval UI", async () => {
	const pi = extension(true, async () => "No");
	const result = await pi.tool("start", {
		name: "compound",
		command: "echo allowed && printf needs-approval",
	});
	assert.equal(result.isError, true);
	assert.equal(pi.prompts.length, 1);
	assert.match(pi.prompts[0].message, /printf needs-approval/);
	assert.doesNotMatch(pi.prompts[0].message, /echo allowed/);
	assert.ok(pi.prompts[0].options.includes("Allow for this session"));
	assert.ok(
		pi.prompts[0].options.some((option) =>
			option.startsWith("Yes, and don’t ask again"),
		),
	);
	assert.match((await pi.tool("list")).content[0].text, /No background jobs/);
});

test("background starts and restarts share session approvals", async () => {
	const pi = extension(true, async () => "Allow for this session");
	assert.equal(
		(
			await pi.tool("start", {
				name: "session",
				command: "printf session-ready",
			})
		).isError,
		undefined,
	);
	assert.equal(
		(await pi.tool("restart", { name: "session" })).isError,
		undefined,
	);
	assert.equal(pi.prompts.length, 1);
	assert.equal(
		fs.existsSync(path.join(pi.ctx.cwd, ".pi", "permissions.local.json")),
		false,
	);
});

test("background approvals can persist standard Bash rules", async () => {
	const pi = extension();
	const save = extension(
		true,
		async () => {
			const choice = save.prompts
				.at(-1)
				?.options.find((option) =>
					option.startsWith("Yes, and don’t ask again"),
				);
			assert.ok(choice);
			return choice;
		},
		pi.ctx.cwd,
	);
	assert.equal(
		(await save.tool("start", { name: "saved", command: "printf saved-ready" }))
			.isError,
		undefined,
	);
	const saved = JSON.parse(
		fs.readFileSync(
			path.join(pi.ctx.cwd, ".pi", "permissions.local.json"),
			"utf8",
		),
	);
	assert.deepEqual(saved.permissions.allow, ["Bash(printf saved-ready *)"]);
	assert.equal(
		(await pi.tool("restart", { name: "saved" })).isError,
		undefined,
	);
	assert.deepEqual(pi.prompts, []);
});

test("restart checks the stored command and original directory, not supplied replacements", async () => {
	const original = project([], ["Bash(printf *)"]);
	const pi = extension(true, async () => "Yes", original);
	await pi.command("start original printf original-ready");
	pi.ctx.cwd = project(["Bash(printf *)"]);
	const result = await pi.tool("restart", {
		name: "original",
		command: "echo harmless",
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /deny rule/);
	assert.deepEqual(pi.prompts, []);
});

test("nested background tool calls use the same permission gate", async () => {
	const pi = extension(true, async () => "No", project([], ["Bash(echo *)"]));
	const result = await pi.tool(
		"start",
		{ name: "sandbox", command: "echo nested" },
		"codemode-call",
	);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /deny rule/);
	assert.match((await pi.tool("list")).content[0].text, /No background jobs/);
});

test("pending agent approval cannot start a job after Pi quits", async () => {
	let approve: ((value: string) => void) | undefined;
	const pi = extension(
		true,
		() =>
			new Promise<string>((resolve) => {
				approve = resolve;
			}),
	);
	const pending = pi.tool("start", { name: "late", command: idle });
	await until(async () => approve !== undefined);
	await pi.shutdown("quit");
	approve?.("Yes");
	assert.equal((await pending).isError, true);
	assert.match(
		(await pi.tool("list")).content[0]?.text ?? "",
		/No background jobs/,
	);
});

test("duplicate and invalid starts cannot replace a running job", async () => {
	const pi = extension();
	await pi.command(`start web ${idle}`);
	const duplicate = await pi.tool("start", { name: "web", command: idle });
	assert.equal(duplicate.isError, true);
	await pi.command("start missing");
	assert.match(pi.notifications.at(-1) ?? "", /Usage/);
	assert.match((await pi.tool("list")).content[0]?.text ?? "", /web.*running/);
});

function killIfPresent(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

test("stop terminates subprocesses as well as their shell", async () => {
	const pi = extension();
	const code =
		"const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(child.pid); setInterval(()=>{},1000)";
	await pi.command(`start tree ${script(code)}`);
	await until(async () =>
		/\d+/.test(
			(await pi.tool("logs", { name: "tree" })).content[0]?.text ?? "",
		),
	);
	const pid = Number(
		(await pi.tool("logs", { name: "tree" })).content[0]?.text.trim(),
	);
	try {
		await pi.command("stop tree");
		await until(async () => {
			try {
				process.kill(pid, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
				throw error;
			}
		});
	} finally {
		killIfPresent(pid);
	}
});

test("completion notifies the owning session without waiting or starting a model turn", async () => {
	const pi = extension();
	await pi.tool("start", {
		name: "finished",
		command: `${script("console.log('private output'); process.exitCode = 7")} secret-argument`,
	});
	await until(async () => pi.messages.length === 1);
	const sent = pi.messages[0];
	assert.equal(sent.message.customType, "background-job-completed");
	assert.equal(sent.message.display, true);
	assert.match(String(sent.message.content), /finished.*7/);
	assert.match(String(sent.message.content), /\/bg logs finished/);
	assert.doesNotMatch(
		String(sent.message.content),
		/private output|secret-argument/,
	);
	assert.deepEqual(sent.message.details, {
		job: { name: "finished", status: "exited", exitCode: 7, exitSignal: null },
		cursor: 15,
	});
	assert.deepEqual(sent.options, { triggerTurn: false });
	assert.equal(
		pi.session.getBranch().filter((entry) => entry.type === "custom_message")
			.length,
		1,
	);
	await pi.tool("wait", { name: "finished" });
	await pi.tool("logs", { name: "finished" });
	assert.equal(pi.messages.length, 1);
});

test("completion messages work without interactive UI", async () => {
	const pi = extension(false);
	await pi.command("start headless printf done");
	await until(async () => pi.messages.length === 1);
	assert.deepEqual(pi.notifications, []);
	assert.deepEqual(pi.messages[0].options, { triggerTurn: false });
	assert.match(String(pi.messages[0].message.content), /headless/);
});

test("completion notifications preserve termination signals", async () => {
	const pi = extension();
	await pi.command("start signalled kill -TERM $$");
	await until(async () => pi.messages.length === 1);
	assert.deepEqual(pi.messages[0].message.details, {
		job: {
			name: "signalled",
			status: "exited",
			exitCode: null,
			exitSignal: "SIGTERM",
		},
		cursor: 0,
	});
	assert.match(String(pi.messages[0].message.content), /SIGTERM/);
});

test("concurrent background jobs each publish one completion", async () => {
	const pi = extension();
	await pi.command("start first printf first");
	await pi.command("start second exit 9");
	await until(async () => pi.messages.length === 2);
	assert.deepEqual(
		pi.messages
			.map(
				({ message }) =>
					(message.details as { job: { name: string } }).job.name,
			)
			.sort(),
		["first", "second"],
	);
	await pi.tool("wait", { name: "first" });
	await pi.tool("wait", { name: "second" });
	assert.equal(pi.messages.length, 2);
});

test("session replacement defers completion until the owning session resumes", async () => {
	const first = extension();
	await first.command(
		`start deferred ${script("const fs = require('node:fs'); setInterval(() => { if (fs.existsSync('release')) process.exit(4); }, 10)")}`,
	);
	await first.shutdown("new");
	const other = extension();
	fs.writeFileSync(path.join(first.ctx.cwd, "release"), "");
	await until(async () =>
		/deferred.*exited/.test((await other.tool("list")).content[0].text),
	);
	assert.deepEqual(first.messages, []);
	assert.deepEqual(other.messages, []);
	const resumed = extension(
		true,
		async () => "Yes",
		first.ctx.cwd,
		first.session,
	);
	await resumed.tool("list");
	assert.equal(resumed.messages.length, 1);
	assert.match(String(resumed.messages[0].message.content), /deferred.*4/);
	assert.deepEqual(first.messages, []);
	assert.deepEqual(other.messages, []);
});

test("reload transfers notification delivery without replaying completed messages", async () => {
	const first = extension();
	await first.command(
		`start reloadable ${script("const fs = require('node:fs'); setInterval(() => { if (fs.existsSync('release')) process.exit(0); }, 10)")}`,
	);
	await first.shutdown("reload");
	const second = extension(
		true,
		async () => "Yes",
		first.ctx.cwd,
		first.session,
	);
	fs.writeFileSync(path.join(first.ctx.cwd, "release"), "");
	await until(async () => second.messages.length === 1);
	assert.deepEqual(first.messages, []);
	await second.shutdown("reload");
	const third = extension(
		true,
		async () => "Yes",
		first.ctx.cwd,
		first.session,
	);
	await third.tool("list");
	assert.deepEqual(third.messages, []);
});

test("explicit stop restart and quit do not emit completion messages for terminated runs", async () => {
	const pi = extension();
	await pi.command(`start controlled ${idle}`);
	await until(async () =>
		(await pi.tool("logs", { name: "controlled" })).content[0].text.includes(
			"ready",
		),
	);
	await pi.command("restart controlled");
	assert.deepEqual(pi.messages, []);
	await pi.command("stop controlled");
	assert.deepEqual(pi.messages, []);
	await pi.command(`start quitting ${idle}`);
	await pi.shutdown("quit");
	assert.deepEqual(pi.messages, []);
});

test("each natural completion of a restarted job is reported", async () => {
	const pi = extension();
	await pi.command("start repeatable printf done");
	await until(async () => pi.messages.length === 1);
	await pi.command("restart repeatable");
	await until(async () => pi.messages.length === 2);
	assert.deepEqual(
		pi.messages.map(
			({ message }) => (message.details as { cursor: number }).cursor,
		),
		[4, 8],
	);
});

test("failed process launches do not leave completion notifications", async () => {
	const pi = extension();
	pi.ctx.cwd = path.join(pi.ctx.cwd, "missing");
	const result = await pi.tool("start", {
		name: "missing",
		command: "echo output",
	});
	assert.equal(result.isError, true);
	assert.match((await pi.tool("list")).content[0].text, /No background jobs/);
	assert.deepEqual(pi.messages, []);
});

test("descendants do not outlive a command whose parent exits", async () => {
	const pi = extension();
	const code =
		"const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); child.unref(); console.log(child.pid)";
	await pi.command(`start tree ${script(code)}`);
	await until(async () =>
		/exited/.test((await pi.tool("list")).content[0]?.text ?? ""),
	);
	const output =
		(await pi.tool("logs", { name: "tree" })).content[0]?.text ?? "";
	const pid = Number(output.trim());
	assert.ok(Number.isInteger(pid) && pid > 0);
	try {
		await until(async () => {
			try {
				process.kill(pid, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
				throw error;
			}
		});
	} finally {
		killIfPresent(pid);
	}
});
