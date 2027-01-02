import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { evaluateBashPermissions } from "../extensions/bash-permission-parser.ts";
import permissionsExtension from "../extensions/permissions.ts";
import { projectSandboxEnabled } from "../extensions/project-sandbox.ts";

vi.mock("../extensions/project-sandbox.ts", { spy: true });

type ToolCallHandler = (
	event: {
		toolName?: string;
		input?: unknown;
		reason?: string;
		toolCallId?: string;
		parentToolCallId?: string;
	},
	ctx: unknown,
) => Promise<unknown>;

const temporaryDirectories: string[] = [];

function createEmptyProject(baseDirectory = os.tmpdir()): string {
	const projectDirectory = fs.mkdtempSync(
		path.join(baseDirectory, "permissions-test-"),
	);
	temporaryDirectories.push(projectDirectory);
	return projectDirectory;
}

function createProject(allow: string[]): string {
	const projectDirectory = createEmptyProject();
	writePiPermissions(projectDirectory, {
		allow: allow.map((rule) => `Bash(${rule})`),
	});
	return projectDirectory;
}

function writePiPermissions(
	projectDirectory: string,
	permissions: { allow?: string[]; ask?: string[]; deny?: string[] },
	fileName = "permissions.json",
): string {
	const settingsDirectory = path.join(projectDirectory, ".pi");
	fs.mkdirSync(settingsDirectory, { recursive: true });
	const settingsPath = path.join(settingsDirectory, fileName);
	fs.writeFileSync(settingsPath, JSON.stringify({ permissions }));
	return settingsPath;
}

function createHandlers(): Map<string, ToolCallHandler> {
	const handlers = new Map<string, ToolCallHandler>();
	permissionsExtension({
		registerTool() {},
		on(eventName: string, callback: ToolCallHandler) {
			handlers.set(eventName, callback);
		},
	} as never);
	return handlers;
}

function createHandler(): ToolCallHandler {
	const handler = createHandlers().get("tool_call");
	assert.ok(
		handler,
		"permissions extension should register a tool_call handler",
	);
	return handler;
}

async function invoke(
	command: string,
	cwd: string,
	selectChoices: string[] = ["No"],
	editedRule?: string | null,
	handler = createHandler(),
) {
	return invokeTool(
		{ toolName: "bash", input: { command } },
		cwd,
		selectChoices,
		editedRule,
		handler,
	);
}

async function invokeTool(
	event: Parameters<ToolCallHandler>[0],
	cwd: string,
	selectChoices: string[] = ["No"],
	editedRule?: string | null,
	handler = createHandler(),
): Promise<{
	result: unknown;
	selectCalls: Array<{ message: string; options: string[] }>;
	editorCalls: Array<{ title: string; initialValue: string }>;
	notifications: Array<{ message: string; level: string }>;
}> {
	const selectCalls: Array<{ message: string; options: string[] }> = [];
	const editorCalls: Array<{ title: string; initialValue: string }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const result = await handler(event, {
		cwd,
		hasUI: true,
		ui: {
			select: async (message: string, options: string[]) => {
				selectCalls.push({ message, options });
				return selectChoices.shift();
			},
			editor: async (title: string, initialValue: string) => {
				editorCalls.push({ title, initialValue });
				return editedRule === null ? undefined : (editedRule ?? initialValue);
			},
			notify: (message: string, level: string) => {
				notifications.push({ message, level });
			},
		},
	});
	return { result, selectCalls, editorCalls, notifications };
}

beforeEach(() => {
	// Exercise the approval flow used on platforms without Seatbelt.
	vi.mocked(projectSandboxEnabled).mockReturnValue(false);
});
afterEach(() => {
	vi.mocked(projectSandboxEnabled).mockReset();
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test("policy prefix rules preserve deny precedence, compound stages and risky command guards", () => {
	const check = (command: string) =>
		evaluateBashPermissions({
			command,
			cwd: process.cwd(),
			sandbox: true,
			allowRules: ["*"],
			denyRules: ["echo forbidden"],
			sessionRules: [],
			executionRules: [
				{ prefix: ["git"], decision: "allow" },
				{ prefix: ["git", "push"], decision: "forbidden" },
				{ prefix: ["echo"], decision: "prompt" },
				{ prefix: ["rm"], decision: "allow" },
			],
		});
	assert.ok(check("echo hi | git 'push' origin main").deniedRule);
	assert.ok(check("echo forbidden").deniedRule);
	assert.equal(check("git status").commands[0].allowed, true);
	assert.equal(check("echo hi").commands[0].allowed, false);
	assert.equal(check("echo hi").commands[0].sessionApprovable, false);
	assert.equal(check("rm file").commands[0].allowed, false);
	assert.equal(check("echo $(echo hi)").commands[0].allowed, false);
});
test("manual ! and !! use Pi's own shell, not the agent sandbox", () => {
	vi.mocked(projectSandboxEnabled).mockReturnValue(true);
	const handlers = createHandlers();
	assert.equal(handlers.has("user_bash"), false);
	assert.ok(handlers.has("tool_call"));
});

test("the sandbox permits the fixer coordinator without allowing unconfined tools", async () => {
	vi.mocked(projectSandboxEnabled).mockReturnValue(true);
	const cwd = createEmptyProject();
	const allowed = await invokeTool({ toolName: "fix_pr" }, cwd);
	assert.equal(allowed.result, undefined);
	const blocked = await invokeTool(
		{ toolName: "unconfined_shell", parentToolCallId: "fixer" },
		cwd,
	);
	assert.match(
		JSON.stringify(blocked.result),
		/not available in project sandbox mode/,
	);
	assert.deepEqual(allowed.selectCalls, []);
	assert.deepEqual(blocked.selectCalls, []);
});

test("session approval can use an exact rule without persisting it", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	const settingsPath = path.join(cwd, ".pi", "permissions.json");
	const originalSettings = fs.readFileSync(settingsPath, "utf8");
	const command = "session-tool run first";
	const first = await invoke(
		command,
		cwd,
		["Allow for this session"],
		command,
		handler,
	);
	assert.equal(first.result, undefined);
	assert.ok(first.selectCalls[0].options.includes("Allow for this session"));

	const repeated = await invoke(command, cwd, [], undefined, handler);
	assert.equal(repeated.result, undefined);
	assert.deepEqual(repeated.selectCalls, []);
	assert.equal(
		fs.existsSync(path.join(cwd, ".pi", "permissions.local.json")),
		false,
	);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), originalSettings);

	for (const [candidate, directory, activeHandler] of [
		['session-tool run "other"', cwd, handler],
		[command, createProject([]), handler],
		[command, cwd, createHandler()],
	] as const) {
		const denied = await invoke(
			candidate,
			directory,
			["No"],
			undefined,
			activeHandler,
		);
		assert.deepEqual(denied.result, { block: true, reason: "Blocked by user" });
		assert.equal(denied.selectCalls.length, 1);
	}
});

for (const rule of [
	"session-tool run *",
	"session-tool run:*",
	"  Bash(session-tool run *)  ",
]) {
	test(`session approval edits and matches rule ${rule}`, async () => {
		const cwd = createProject([]);
		const handler = createHandler();
		const command = "session-tool run first > output.log";
		const first = await invoke(
			command,
			cwd,
			["Allow for this session"],
			rule,
			handler,
		);
		assert.equal(first.result, undefined);
		assert.deepEqual(first.editorCalls, [
			{
				title: "Amend Bash permission rule",
				initialValue: "session-tool run first *",
			},
		]);
		const repeated = await invoke(
			"session-tool run second",
			cwd,
			[],
			undefined,
			handler,
		);
		assert.equal(repeated.result, undefined);
		assert.deepEqual(repeated.selectCalls, []);
		const denied = await invoke(
			"session-tool other second",
			cwd,
			["No"],
			undefined,
			handler,
		);
		assert.deepEqual(denied.result, { block: true, reason: "Blocked by user" });
		assert.equal(
			fs.existsSync(path.join(cwd, ".pi", "permissions.local.json")),
			false,
		);
	});
}

for (const editedRule of [null, "", "   "]) {
	test(`cancelling or emptying the session rule blocks approval (${JSON.stringify(editedRule)})`, async () => {
		const cwd = createProject([]);
		const handler = createHandler();
		const first = await invoke(
			"session-tool",
			cwd,
			["Allow for this session"],
			editedRule,
			handler,
		);
		assert.deepEqual(first.result, {
			block: true,
			reason: "Permission rule save cancelled",
		});
		const repeated = await invoke(
			"session-tool",
			cwd,
			["No"],
			undefined,
			handler,
		);
		assert.deepEqual(repeated.result, {
			block: true,
			reason: "Blocked by user",
		});
		assert.equal(
			fs.existsSync(path.join(cwd, ".pi", "permissions.local.json")),
			false,
		);
	});
}

test("broad session rules preserve deny rules, always-prompt commands, and syntax checks", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	assert.equal(
		(
			await invoke(
				"session-tool",
				cwd,
				["Allow for this session"],
				"*",
				handler,
			)
		).result,
		undefined,
	);
	assert.equal(
		(await invoke("other-tool", cwd, [], undefined, handler)).result,
		undefined,
	);
	writePiPermissions(cwd, { deny: ["Bash(denied-tool)"] });
	const denied = await invoke("denied-tool", cwd, [], undefined, handler);
	assert.deepEqual(denied.result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(denied-tool)"',
	});
	for (const command of [
		"git push",
		"rm file",
		"echo $(date)",
		"session-tool > .hidden",
	]) {
		const blocked = await invoke(command, cwd, ["No"], undefined, handler);
		assert.deepEqual(blocked.result, {
			block: true,
			reason: "Blocked by user",
		});
		assert.equal(blocked.selectCalls.length, 1);
	}
});

test("session changes during rule editing discard the approval", async () => {
	const cwd = createProject([]);
	const handlers = createHandlers();
	const handler = handlers.get("tool_call");
	assert.ok(handler);
	const result = await handler(
		{ toolName: "bash", input: { command: "session-tool" } },
		{
			cwd,
			hasUI: true,
			ui: {
				select: async () => "Allow for this session",
				editor: async () => {
					await handlers.get("session_shutdown")?.({ reason: "new" }, { cwd });
					return "session-tool *";
				},
			},
		},
	);
	assert.deepEqual(result, {
		block: true,
		reason: "Session changed during permission approval",
	});
	const repeated = await invoke(
		"session-tool",
		cwd,
		["No"],
		undefined,
		handler,
	);
	assert.deepEqual(repeated.result, { block: true, reason: "Blocked by user" });
});

for (const eventName of ["session_start", "session_shutdown"]) {
	for (const reason of ["startup", "reload", "new", "resume", "fork", "quit"]) {
		if (eventName === "session_start" && reason === "quit") continue;
		if (eventName === "session_shutdown" && reason === "startup") continue;
		test(`discards session approval on ${eventName}: ${reason}`, async () => {
			const cwd = createProject([]);
			const handlers = createHandlers();
			const handler = handlers.get("tool_call");
			assert.ok(handler);
			assert.equal(
				(
					await invoke(
						"session-tool",
						cwd,
						["Allow for this session"],
						undefined,
						handler,
					)
				).result,
				undefined,
			);
			const lifecycleHandler = handlers.get(eventName);
			assert.ok(lifecycleHandler);
			await lifecycleHandler({ reason }, { cwd });
			const repeated = await invoke(
				"session-tool",
				cwd,
				["No"],
				undefined,
				handler,
			);
			assert.deepEqual(repeated.result, {
				block: true,
				reason: "Blocked by user",
			});
		});
	}
}

test("session approvals survive turns and compaction", async () => {
	const cwd = createProject([]);
	const handlers = createHandlers();
	const handler = handlers.get("tool_call");
	assert.ok(handler);
	assert.equal(
		(
			await invoke(
				"session-tool",
				cwd,
				["Allow for this session"],
				undefined,
				handler,
			)
		).result,
		undefined,
	);
	for (const eventName of ["turn_end", "agent_end", "session_compact"]) {
		await handlers.get(eventName)?.({}, { cwd });
	}
	const repeated = await invoke("session-tool", cwd, [], undefined, handler);
	assert.equal(repeated.result, undefined);
	assert.deepEqual(repeated.selectCalls, []);
});

test("session approval never overrides a newly configured deny rule", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	assert.equal(
		(
			await invoke(
				"session-tool",
				cwd,
				["Allow for this session"],
				undefined,
				handler,
			)
		).result,
		undefined,
	);
	writePiPermissions(cwd, { deny: ["Bash(session-tool)"] });
	const denied = await invoke("session-tool", cwd, [], undefined, handler);
	assert.deepEqual(denied.result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(session-tool)"',
	});
	assert.deepEqual(denied.selectCalls, []);
});

test("does not offer session approval for always-prompt commands or unsafe syntax", async () => {
	const cwd = createProject([]);
	for (const command of [
		"rm file",
		"git push",
		"gh pr create --fill",
		"echo $(date)",
		"session-tool > .hidden",
	]) {
		const denied = await invoke(command, cwd, ["Allow for this session"]);
		assert.deepEqual(denied.result, { block: true, reason: "Blocked by user" });
		assert.equal(
			denied.selectCalls[0].options.includes("Allow for this session"),
			false,
		);
	}
});

test("session approval rechecks output safety and supports calls without a UI", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	const command = "session-tool > output.log";
	assert.equal(
		(await invoke(command, cwd, ["Allow for this session"], undefined, handler))
			.result,
		undefined,
	);
	assert.equal(
		await handler(
			{ toolName: "bash", input: { command } },
			{ cwd, hasUI: false },
		),
		undefined,
	);
	fs.writeFileSync(path.join(cwd, "output.log"), "existing content");
	const denied = await invoke(command, cwd, ["No"], undefined, handler);
	assert.deepEqual(denied.result, { block: true, reason: "Blocked by user" });
	assert.equal(
		denied.selectCalls[0].options.includes("Allow for this session"),
		false,
	);
});

test("session approvals apply immediately within compound commands without approving other stages", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	const approved = await invoke(
		"session-tool | session-tool",
		cwd,
		["Allow for this session"],
		undefined,
		handler,
	);
	assert.equal(approved.result, undefined);
	assert.equal(approved.selectCalls.length, 1);
	const denied = await invoke(
		"session-tool && other-tool",
		cwd,
		["No"],
		undefined,
		handler,
	);
	assert.deepEqual(denied.result, { block: true, reason: "Blocked by user" });
	assert.equal(denied.selectCalls.length, 1);
	assert.match(denied.selectCalls[0].message, /other-tool/);
});

test("queued calls reuse newly granted session approval", async () => {
	const cwd = createProject([]);
	const handler = createHandler();
	const results = await Promise.all([
		invoke("session-tool", cwd, ["Allow for this session"], undefined, handler),
		invoke("session-tool", cwd, ["No"], undefined, handler),
	]);
	assert.equal(results[0].result, undefined);
	assert.equal(results[1].result, undefined);
	assert.deepEqual(results[1].selectCalls, []);
});

test("session changes invalidate outstanding approvals and queued calls", async () => {
	const cwd = createProject([]);
	const handlers = createHandlers();
	const handler = handlers.get("tool_call");
	assert.ok(handler);
	const pending = handler(
		{ toolName: "bash", input: { command: "session-tool" } },
		{
			cwd,
			hasUI: true,
			ui: {
				select: async () => {
					await handlers.get("session_shutdown")?.({ reason: "new" }, { cwd });
					return "Allow for this session";
				},
			},
		},
	);
	const queued = invoke("other-tool", cwd, ["Yes"], undefined, handler);
	assert.deepEqual(await pending, {
		block: true,
		reason: "Session changed during permission approval",
	});
	assert.deepEqual((await queued).result, {
		block: true,
		reason: "Session changed during permission approval",
	});
	assert.deepEqual(
		(await invoke("session-tool", cwd, ["No"], undefined, handler)).result,
		{ block: true, reason: "Blocked by user" },
	);
});

test("allows a simple command matching a Bash allow rule", async () => {
	const projectDirectory = createProject(["git add *"]);
	const { result, selectCalls } = await invoke(
		"git add Sources/Sentry/SentryClient.m",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

describe("MCP permissions", () => {
	const toolName = "mcp__linear__get_issue";
	const event = { toolName, input: { id: "issue-123" } };
	const saveChoice = `Yes, and don’t ask again for: MCP(${toolName})`;

	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const parentToolCallId of [undefined, "codemode-call"]) {
		test(`prompts for an unmatched ${parentToolCallId ? "nested" : "direct"} MCP call`, async () => {
			const { result, selectCalls } = await invokeTool(
				{
					...event,
					toolCallId: parentToolCallId ? "codemode-call/1" : "call",
					parentToolCallId,
				},
				createProject([]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
			assert.match(selectCalls[0].message, /MCP tool/);
			assert.match(selectCalls[0].message, /mcp__linear__get_issue/);
			assert.match(selectCalls[0].message, /issue-123/);
			assert.deepEqual(selectCalls[0].options, [
				"Yes",
				saveChoice,
				"Allow for this session",
				"No",
			]);
		});
	}

	for (const call of [
		event,
		{ toolName: "list_mcp_resources", input: {} },
		{ toolName: "list_mcp_resource_templates", input: {} },
		{
			toolName: "read_mcp_resource",
			input: { server: "example", uri: "file:///readme.txt" },
		},
	]) {
		test(`fails closed without UI for ${call.toolName}`, async () => {
			const result = await createHandler()(call, {
				cwd: createProject([]),
				hasUI: false,
			});
			assert.deepEqual(result, {
				block: true,
				reason:
					"MCP tool is not allowed by configured permissions and no UI is available.",
			});
		});
	}

	for (const scope of ["project", "global"]) {
		for (const fileName of ["permissions.json", "permissions.local.json"]) {
			test(`reads MCP rules from ${scope} ${fileName}`, async () => {
				const cwd = createEmptyProject();
				const directory =
					scope === "project"
						? path.join(cwd, ".pi")
						: path.join(os.homedir(), ".pi", "agent");
				fs.mkdirSync(directory, { recursive: true });
				fs.writeFileSync(
					path.join(directory, fileName),
					JSON.stringify({
						permissions: { allow: [`MCP(${toolName})`] },
					}),
				);
				const result = await createHandler()(event, { cwd, hasUI: false });
				assert.equal(result, undefined);
			});
		}
	}

	for (const pattern of [toolName, "mcp__linear__*", "mcp__linear__get_*"]) {
		test(`matches MCP pattern ${pattern} without crossing tool or server boundaries`, async () => {
			const cwd = createEmptyProject();
			writePiPermissions(cwd, { allow: [`MCP(${pattern})`] });
			const allowed = await invokeTool(event, cwd);
			assert.equal(allowed.result, undefined);
			assert.deepEqual(allowed.selectCalls, []);
			const denied = await invokeTool(
				{ toolName: "mcp__other__get_issue", input: {} },
				cwd,
			);
			assert.deepEqual(denied.result, {
				block: true,
				reason: "Blocked by user",
			});
		});
	}

	test("exact MCP rules do not approve a different tool on the same server", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { allow: [`MCP(${toolName})`] });
		const { result } = await invokeTool(
			{ toolName: `${toolName}_details`, input: {} },
			cwd,
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	});

	test("MCP deny rules override ask, allow, and session approvals across files", async () => {
		const cwd = createEmptyProject();
		const handler = createHandler();
		await invokeTool(
			event,
			cwd,
			["Allow for this session"],
			undefined,
			handler,
		);
		writePiPermissions(cwd, { allow: ["MCP(*)"], ask: [`MCP(${toolName})`] });
		writePiPermissions(
			cwd,
			{ deny: ["MCP(mcp__linear__*)"] },
			"permissions.local.json",
		);
		const { result, selectCalls } = await invokeTool(
			event,
			cwd,
			["Yes"],
			undefined,
			handler,
		);
		assert.deepEqual(result, {
			block: true,
			reason: 'MCP tool matches deny rule "MCP(mcp__linear__*)"',
		});
		assert.deepEqual(selectCalls, []);
	});

	test("MCP ask rules override allow and session approvals", async () => {
		const cwd = createEmptyProject();
		const handler = createHandler();
		await invokeTool(
			event,
			cwd,
			["Allow for this session"],
			undefined,
			handler,
		);
		writePiPermissions(cwd, { allow: ["MCP(*)"], ask: [`MCP(${toolName})`] });
		const { result, selectCalls } = await invokeTool(
			event,
			cwd,
			["No"],
			undefined,
			handler,
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.deepEqual(selectCalls[0].options, ["Yes", "No"]);
		const headless = await handler(event, { cwd, hasUI: false });
		assert.deepEqual(headless, {
			block: true,
			reason: "MCP tool requires approval and no UI is available.",
		});
	});

	test("one-time approval does not approve later calls or save a rule", async () => {
		const cwd = createEmptyProject();
		const handler = createHandler();
		const approved = await invokeTool(event, cwd, ["Yes"], undefined, handler);
		assert.equal(approved.result, undefined);
		const repeated = await invokeTool(event, cwd, ["No"], undefined, handler);
		assert.deepEqual(repeated.result, {
			block: true,
			reason: "Blocked by user",
		});
		assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
	});

	test("saves exact MCP approvals locally without modifying other permission kinds", async () => {
		const cwd = createEmptyProject();
		const permissionsPath = writePiPermissions(
			cwd,
			{
				allow: ["Bash(custom-tool *)"],
				ask: ["MCP(mcp__linear__update_issue)"],
				deny: ["MCP(mcp__linear__delete_issue)"],
			},
			"permissions.local.json",
		);
		const { result, editorCalls, notifications } = await invokeTool(
			event,
			cwd,
			[saveChoice],
		);
		assert.equal(result, undefined);
		assert.deepEqual(editorCalls, [
			{ title: "Amend MCP permission rule", initialValue: toolName },
		]);
		assert.deepEqual(JSON.parse(fs.readFileSync(permissionsPath, "utf8")), {
			permissions: {
				allow: ["Bash(custom-tool *)", `MCP(${toolName})`],
				ask: ["MCP(mcp__linear__update_issue)"],
				deny: ["MCP(mcp__linear__delete_issue)"],
			},
		});
		assert.deepEqual(notifications, [
			{
				message: `Saved MCP(${toolName}) to ${permissionsPath}`,
				level: "info",
			},
		]);
		const repeated = await invokeTool(event, cwd);
		assert.equal(repeated.result, undefined);
		assert.deepEqual(repeated.selectCalls, []);
	});

	for (const choice of [saveChoice, "Allow for this session"]) {
		test(`supports edited wildcard MCP rules for ${choice}`, async () => {
			const cwd = createEmptyProject();
			const handler = createHandler();
			const approved = await invokeTool(
				event,
				cwd,
				[choice],
				" MCP(mcp__linear__get_*) ",
				handler,
			);
			assert.equal(approved.result, undefined);
			const repeated = await invokeTool(
				{ toolName: "mcp__linear__get_team", input: {} },
				cwd,
				[],
				undefined,
				handler,
			);
			assert.equal(repeated.result, undefined);
			assert.deepEqual(repeated.selectCalls, []);
			if (choice === "Allow for this session") {
				assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
				const otherSession = await invokeTool(event, cwd);
				assert.deepEqual(otherSession.result, {
					block: true,
					reason: "Blocked by user",
				});
			}
		});

		for (const rule of [null, "", "   "]) {
			test(`blocks cancelled ${choice} editing with ${JSON.stringify(rule)}`, async () => {
				const cwd = createEmptyProject();
				const { result } = await invokeTool(event, cwd, [choice], rule);
				assert.deepEqual(result, {
					block: true,
					reason: "Permission rule save cancelled",
				});
				assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
			});
		}
	}

	for (const eventName of ["session_start", "session_shutdown"]) {
		test(`discards MCP session approval on ${eventName}`, async () => {
			const cwd = createEmptyProject();
			const handlers = createHandlers();
			const handler = handlers.get("tool_call");
			assert.ok(handler);
			await invokeTool(
				event,
				cwd,
				["Allow for this session"],
				undefined,
				handler,
			);
			await handlers.get(eventName)?.({ reason: "new" }, { cwd });
			const { result } = await invokeTool(
				event,
				cwd,
				["No"],
				undefined,
				handler,
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		});
	}

	test("session changes invalidate pending and queued MCP approvals", async () => {
		const cwd = createEmptyProject();
		const handlers = createHandlers();
		const handler = handlers.get("tool_call");
		assert.ok(handler);
		const pending = handler(event, {
			cwd,
			hasUI: true,
			ui: {
				select: async () => {
					await handlers.get("session_shutdown")?.({ reason: "new" }, { cwd });
					return "Yes";
				},
			},
		});
		const queued = invokeTool(event, cwd, ["Yes"], undefined, handler);
		assert.deepEqual(await pending, {
			block: true,
			reason: "Session changed during permission approval",
		});
		assert.deepEqual((await queued).result, {
			block: true,
			reason: "Session changed during permission approval",
		});
	});

	test("queued MCP calls reuse session approval without another prompt", async () => {
		const cwd = createEmptyProject();
		const handler = createHandler();
		const [first, second] = await Promise.all([
			invokeTool(event, cwd, ["Allow for this session"], undefined, handler),
			invokeTool(event, cwd, ["No"], undefined, handler),
		]);
		assert.equal(first.result, undefined);
		assert.equal(first.selectCalls.length, 1);
		assert.equal(second.result, undefined);
		assert.deepEqual(second.selectCalls, []);
	});

	test("MCP session approvals do not apply to another working directory", async () => {
		const cwd = createEmptyProject();
		const handler = createHandler();
		const approved = await invokeTool(
			event,
			cwd,
			["Allow for this session"],
			undefined,
			handler,
		);
		assert.equal(approved.result, undefined);
		const other = await invokeTool(
			event,
			createEmptyProject(),
			["No"],
			undefined,
			handler,
		);
		assert.deepEqual(other.result, { block: true, reason: "Blocked by user" });
	});

	test("a failed MCP rule save blocks the call without overwriting the target", async () => {
		const cwd = createEmptyProject();
		const target = path.join(cwd, ".pi");
		fs.writeFileSync(target, "existing content");
		const { result, notifications } = await invokeTool(event, cwd, [
			saveChoice,
		]);
		assert.ok(result && typeof result === "object" && "block" in result);
		assert.equal(result.block, true);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0].level, "error");
		assert.equal(fs.readFileSync(target, "utf8"), "existing content");
	});

	test("Bash and MCP wildcard rules and session approvals remain separate", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { allow: ["Bash(*)"] });
		const handler = createHandler();
		const mcp = await invokeTool(event, cwd);
		assert.deepEqual(mcp.result, { block: true, reason: "Blocked by user" });
		writePiPermissions(cwd, { allow: ["MCP(*)"] });
		const bash = await invoke("custom-tool", cwd);
		assert.deepEqual(bash.result, { block: true, reason: "Blocked by user" });
		writePiPermissions(cwd, { allow: [] });
		await invoke("custom-tool", cwd, ["Allow for this session"], "*", handler);
		assert.deepEqual(
			(await invokeTool(event, cwd, ["No"], undefined, handler)).result,
			{ block: true, reason: "Blocked by user" },
		);
		const otherHandler = createHandler();
		await invokeTool(event, cwd, ["Allow for this session"], "*", otherHandler);
		assert.deepEqual(
			(await invoke("custom-tool", cwd, ["No"], undefined, otherHandler))
				.result,
			{ block: true, reason: "Blocked by user" },
		);
	});

	test("malformed MCP configuration cannot fall through to a broader allow", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { allow: ["MCP(*)"] });
		const localPath = path.join(cwd, ".pi", "permissions.local.json");
		for (const content of [
			"invalid JSON",
			JSON.stringify({ permissions: { deny: "MCP(*)" } }),
			JSON.stringify({ permissions: { ask: "MCP(*)" } }),
		]) {
			fs.writeFileSync(localPath, content);
			await assert.rejects(
				createHandler()(event, { cwd, hasUI: false }),
				/Invalid JSON|Expected .* to be an array/,
			);
		}
	});

	test("ignores non-MCP tools and codemode wrappers", async () => {
		const handler = createHandler();
		for (const name of ["read", "custom_tool", "codemode", "tool_search"]) {
			assert.equal(
				await handler(
					{ toolName: name, input: {} },
					{ cwd: createEmptyProject(), hasUI: false },
				),
				undefined,
			);
		}
	});
});

test("allows a Bash command matching a project Pi permission", async () => {
	const projectDirectory = createEmptyProject();
	writePiPermissions(projectDirectory, {
		allow: ["Bash(project-tool deploy *)"],
	});

	const { result, selectCalls } = await invoke(
		"project-tool deploy staging",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a Bash command matching a local project Pi permission", async () => {
	const projectDirectory = createEmptyProject();
	writePiPermissions(
		projectDirectory,
		{ allow: ["Bash(local-project-tool deploy *)"] },
		"permissions.local.json",
	);

	const { result, selectCalls } = await invoke(
		"local-project-tool deploy staging",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a Bash command matching a global Pi permission", async () => {
	const projectDirectory = createEmptyProject();
	const temporaryHome = createEmptyProject();
	const previousHome = process.env.HOME;
	process.env.HOME = temporaryHome;
	const globalPermissionsDirectory = path.join(temporaryHome, ".pi", "agent");
	fs.mkdirSync(globalPermissionsDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(globalPermissionsDirectory, "permissions.json"),
		JSON.stringify({
			permissions: { allow: ["Bash(global-tool inspect *)"] },
		}),
	);

	try {
		const { result, selectCalls } = await invoke(
			"global-tool inspect target",
			projectDirectory,
		);

		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("allows a Bash command matching a local global Pi permission", async () => {
	const projectDirectory = createEmptyProject();
	const temporaryHome = createEmptyProject();
	const previousHome = process.env.HOME;
	process.env.HOME = temporaryHome;
	const globalPermissionsDirectory = path.join(temporaryHome, ".pi", "agent");
	fs.mkdirSync(globalPermissionsDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(globalPermissionsDirectory, "permissions.local.json"),
		JSON.stringify({
			permissions: { allow: ["Bash(global-local-tool inspect *)"] },
		}),
	);

	try {
		const { result, selectCalls } = await invoke(
			"global-local-tool inspect target",
			projectDirectory,
		);

		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("allows a quoted grep pattern when grep is allowlisted", async () => {
	const projectDirectory = createProject(["grep *"]);
	const { result, selectCalls } = await invoke(
		'grep -R "getOptions" -n Sources/Sentry/include Sources/Sentry/Public Sources/Sentry Sources/Swift',
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a quoted playwright run-code handler with arrow functions", async () => {
	const projectDirectory = createProject([
		"playwright-cli -s=lightbox run-code *",
	]);
	const { result, selectCalls } = await invoke(
		`playwright-cli -s=lightbox run-code "async page => { const box = await page.locator('.lightbox__image').boundingBox(); if (!box) throw new Error('image missing'); const x = box.x + box.width / 2; const y = box.y + box.height / 2; await page.touchscreen.tap(x, y); await page.waitForTimeout(100); await page.touchscreen.tap(x, y); return await page.locator('.lightbox__image').evaluate(el => el.style.transform); }"`,
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows any playwright-cli command matching a wildcard allow rule", async () => {
	const projectDirectory = createProject(["playwright-cli *"]);
	const { result, selectCalls } = await invoke(
		`playwright-cli -s=lightbox run-code "async page => { const box = await page.locator('.lightbox__image').boundingBox(); if (!box) throw new Error('image missing'); const x = box.x + box.width / 2; const y = box.y + box.height / 2; await page.touchscreen.tap(x, y); await page.waitForTimeout(100); await page.touchscreen.tap(x, y); return await page.locator('.lightbox__image').evaluate(el => el.style.transform); }"`,
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("blocks Bash commands denied by shared and local project Pi permission files", async () => {
	const projectDirectory = createEmptyProject();
	writePiPermissions(projectDirectory, {
		deny: ["Bash(cat shared-pi.txt)"],
	});
	writePiPermissions(
		projectDirectory,
		{ deny: ["Bash(cat local-pi.txt)"] },
		"permissions.local.json",
	);

	for (const fileName of ["shared-pi.txt", "local-pi.txt"]) {
		const command = `cat ${fileName}`;
		const { result, selectCalls } = await invoke(command, projectDirectory);

		assert.deepEqual(result, {
			block: true,
			reason: `Bash command matches deny rule "Bash(${command})"`,
		});
		assert.deepEqual(selectCalls, []);
	}
});

test("blocks Bash commands denied by shared and local global Pi permission files", async () => {
	const projectDirectory = createEmptyProject();
	const temporaryHome = createEmptyProject();
	const previousHome = process.env.HOME;
	process.env.HOME = temporaryHome;
	const piDirectory = path.join(temporaryHome, ".pi", "agent");
	fs.mkdirSync(piDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(piDirectory, "permissions.json"),
		JSON.stringify({
			permissions: { deny: ["Bash(cat global-shared-pi.txt)"] },
		}),
	);
	fs.writeFileSync(
		path.join(piDirectory, "permissions.local.json"),
		JSON.stringify({
			permissions: { deny: ["Bash(cat global-local-pi.txt)"] },
		}),
	);

	try {
		for (const fileName of ["global-shared-pi.txt", "global-local-pi.txt"]) {
			const command = `cat ${fileName}`;
			const { result, selectCalls } = await invoke(command, projectDirectory);

			assert.deepEqual(result, {
				block: true,
				reason: `Bash command matches deny rule "Bash(${command})"`,
			});
			assert.deepEqual(selectCalls, []);
		}
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("saves new Bash permissions only to local Pi permissions", async () => {
	const projectDirectory = createProject(["existing-tool *"]);
	const sharedPermissionsPath = path.join(
		projectDirectory,
		".pi",
		"permissions.json",
	);
	const originalPermissions = fs.readFileSync(sharedPermissionsPath, "utf8");

	const { result, notifications } = await invoke(
		"release-tool deploy staging",
		projectDirectory,
		["Yes, and don’t ask again for: release-tool deploy staging *"],
		"release-tool deploy *",
	);

	assert.equal(result, undefined);
	const piPermissionsPath = path.join(
		projectDirectory,
		".pi",
		"permissions.local.json",
	);
	assert.equal(fs.existsSync(piPermissionsPath), true);
	assert.deepEqual(JSON.parse(fs.readFileSync(piPermissionsPath, "utf8")), {
		permissions: { allow: ["Bash(release-tool deploy *)"] },
	});
	assert.equal(
		fs.readFileSync(sharedPermissionsPath, "utf8"),
		originalPermissions,
	);
	assert.deepEqual(notifications, [
		{
			message: `Saved Bash(release-tool deploy *) to ${path.join(projectDirectory, ".pi", "permissions.local.json")}`,
			level: "info",
		},
	]);
});

test("preserves existing local Pi permission content when saving", async () => {
	const projectDirectory = createEmptyProject();
	const permissionsPath = writePiPermissions(
		projectDirectory,
		{
			allow: ["Read(*)"],
			deny: ["Bash(git push *)"],
		},
		"permissions.local.json",
	);
	const existing = JSON.parse(fs.readFileSync(permissionsPath, "utf8"));
	existing.audit = true;
	fs.writeFileSync(permissionsPath, JSON.stringify(existing));

	const { result } = await invoke(
		"release-tool deploy staging",
		projectDirectory,
		["Yes, and don’t ask again for: release-tool deploy staging *"],
		"release-tool deploy *",
	);

	assert.equal(result, undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(permissionsPath, "utf8")), {
		permissions: {
			allow: ["Read(*)", "Bash(release-tool deploy *)"],
			deny: ["Bash(git push *)"],
		},
		audit: true,
	});
});

test("allows a git commit matching a configured allow rule", async () => {
	const { result, selectCalls } = await invoke(
		'git commit -m "message"',
		createProject(["git *"]),
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("prompts for a git commit without a matching allow rule", async () => {
	const { result, selectCalls } = await invoke(
		'git commit -m "message"',
		createEmptyProject(),
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /git commit -m "message"/);
	assert.equal(selectCalls[0].options.length, 4);
});

test("denies a git commit matching both allow and deny rules", async () => {
	const cwd = createEmptyProject();
	writePiPermissions(cwd, {
		allow: ["Bash(git *)"],
		deny: ["Bash(git commit *)"],
	});
	const { result, selectCalls } = await invoke('git commit -m "message"', cwd);

	assert.deepEqual(result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(git commit *)"',
	});
	assert.deepEqual(selectCalls, []);
});

test("requires approval for a git push after Git global options", async () => {
	const projectDirectory = createProject(["git *"]);
	const { result, selectCalls } = await invoke(
		"git -C repository -c user.name=bot push origin main",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(
		selectCalls[0].message,
		/git -C repository -c user.name=bot push origin main/,
	);
});

test("prompts for mutating forms of built-in inspection commands", async () => {
	const cwd = createEmptyProject();
	for (const command of [
		"find . -name '*.ts' -delete",
		"find . -exec rm {} +",
		"find . -execdir rm {} +",
		"find . -ok rm {} +",
		"find . -fprint output.txt",
		"sed -i 's/old/new/' file.txt",
		"sed --in-place 's/old/new/' file.txt",
		"sed 'w output.txt' file.txt",
		"sed 'e id' file.txt",
		"sed -n '1,20p' -i file.txt",
		"xargs rm",
		"awk '{ system(\"rm file\") }' file.txt",
		"sort -o output.txt file.txt",
		"sort --output=output.txt file.txt",
		"sort -uooutput.txt file.txt",
		"git diff --output=output.patch",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("mutating inspection flags still prompt under broad allow rules", async () => {
	const cwd = createProject(["find *", "sed *", "sort *", "git *"]);
	for (const command of [
		"find . -delete",
		"sed -i.bak 's/a/b/' file",
		"sort -o output file",
		"git diff --output output.patch",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("prompts for additional writes and executions exposed by inspection utilities", async () => {
	const cwd = createEmptyProject();
	for (const command of [
		"rg --pre=sh pattern .",
		"rg --hostname-bin=sh pattern .",
		"tree -fo output.txt",
		"tree -o output.txt",
		"uniq input.txt output.txt",
		"base64 -o output.txt",
		"yq -i '.value = 1' input.yml",
		"yq -Pi '.value = 1' input.yml",
		"yq --split-exp '.name' input.yml",
		"yq --security-enable-system-operator 'system(\"id\")' input.yml",
		"date 010100002025",
		"sort --compress-program=sh input.txt",
		"sort -T . input.txt",
		"git config --list --edit",
		"git fetch origin --force",
		"git reflog expire --all",
		"git branch --list -d topic",
		"git branch --list -vd topic",
		"git branch --list -u origin/main topic",
		"git tag --list -d v1",
		"git diff --ext-diff",
		"git grep --open-files-in-pager=sh pattern",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("does not auto-allow shell expansions hidden inside quoted arguments", async () => {
	const cwd = createEmptyProject();
	for (const command of [
		'find . -name "$(touch output.txt)"',
		'rg "`touch output.txt`" .',
		"find . $FLAGS",
		"find . \\-delete",
		"sort \\-o output.txt input.txt",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("keeps read-only find, sed, sort and git diff automatically allowed", async () => {
	const cwd = createEmptyProject();
	for (const command of [
		"find . -name '*.ts' -print",
		"sed -n '1,20p' file.txt",
		"sort file.txt",
		"git diff --stat",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("auto-allows single sed substitutions without project allow rules", async () => {
	const cwd = createEmptyProject();
	for (const command of [
		"sed -E 's/[[:alnum:]._%+-]+@[[:alnum:].-]+/[redacted-email]/g'",
		"cat contacts.txt | sed -E 's/[[:alnum:]._%+-]+@[[:alnum:].-]+/[redacted-email]/g'",
		"sed 's/old/new/' file.txt",
		"sed -n -E 's/old/new/g' file.txt",
		"sed 's/old//' file.txt",
		"sed 's/old/new;literal/g' file.txt",
		"sed 's/old/e w output.txt/g' file.txt",
		String.raw`sed 's/old\/path/new\/path/g' file.txt`,
		String.raw`sed 's/old/\\/g' file.txt`,
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("keeps unsafe and unsupported sed substitutions behind approval", async () => {
	for (const cwd of [createEmptyProject(), createProject(["sed *"])]) {
		for (const command of [
			"sed -i 's/old/new/g' file.txt",
			"sed -E -i.bak 's/old/new/g' file.txt",
			"sed -E --in-place 's/old/new/g' file.txt",
			"sed -E 's/old/new/e' file.txt",
			"sed -E 's/old/new/ge' file.txt",
			"sed -E 's/old/new/w output.txt' file.txt",
			"sed -E 's/old/new/gw output.txt' file.txt",
			"sed -E 's/old/new/;e id' file.txt",
			"sed -E 's/old/new/;w output.txt' file.txt",
			"sed -E 's/old/new/\nw output.txt' file.txt",
			String.raw`sed -E 's/old/new\
w output.txt/' file.txt`,
			"sed -E 's/old/new/g' -e 'e id' file.txt",
			"sed -E 's/old/new/g' -f script.sed file.txt",
			"sed -E 's/old/new' file.txt",
			"sed -E 's/old/new/g' file.txt | custom-tool",
		]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(
				result,
				{ block: true, reason: "Blocked by user" },
				command,
			);
			assert.equal(selectCalls.length, 1, command);
		}
	}
});

test("allows a non-blocked Git subcommand matching an allow rule", async () => {
	const projectDirectory = createProject(["git *"]);
	const { result, selectCalls } = await invoke(
		"git --no-pager log -1",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows an escaped line continuation within a matching command", async () => {
	const projectDirectory = createProject(["git add *"]);
	const { result, selectCalls } = await invoke(
		"git add first-file \\\nsecond-file",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("prompts for an unallowlisted command in a newline-separated script", async () => {
	const projectDirectory = createProject(["git add *"]);
	const { result, selectCalls } = await invoke(
		'git add first-file\ngit commit -m "unexpected commit"',
		projectDirectory,
		["No"],
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /git commit -m "unexpected commit"/);
	assert.equal(selectCalls[0].options.length, 4);
});

test("allows a pipeline when every command matches an allow rule", async () => {
	const projectDirectory = createProject(["grep *", "head *"]);
	const { result, selectCalls } = await invoke(
		'grep -R "SentryDependencyContainerSwiftHelper" -n Sources/Swift Sources/Sentry | head -150',
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a pipeline with backslashes in a single-quoted search pattern", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		String.raw`git diff --cached -- fastlane/lanes | rg -n -C 4 '\bif\b|\bunless\b' | head -110`,
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a pipeline with regex syntax inside a single-quoted pattern", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"rg -n '^#include|^static .*\\{|^void .*\\{|^return |^typedef ' Targets/HALPlugin/Sources --glob '*.{c,h}' | head -95",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("prompts for each unallowlisted command in a pipeline and offers an amend option", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"unapproved-search Sources | unapproved-head -250",
		projectDirectory,
		["Yes", "No"],
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 2);
	assert.match(selectCalls[0].message, /unapproved-search Sources/);
	assert.match(selectCalls[1].message, /unapproved-head -250/);
	assert.match(selectCalls[0].options[1], /unapproved-search Sources \*/);
	assert.match(selectCalls[1].options[1], /unapproved-head -250 \*/);
});

test("allows a pipeline with stderr redirected to stdout when every stage matches an allow rule", async () => {
	const projectDirectory = createProject(["sentry issue view *", "head *"]);
	const { result, selectCalls } = await invoke(
		"sentry issue view 7642532706 --json 2>&1 | head -100",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("requires approval when a word follows the file descriptor duplication", async () => {
	const projectDirectory = createProject(["sentry issue view *"]);
	const { result, selectCalls } = await invoke(
		"sentry issue view 7642532706 --json 2>&1extra",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("allows a command with stderr redirected to /dev/null when it matches an allow rule", async () => {
	const projectDirectory = createProject(["sentry trace logs *"]);
	const { result, selectCalls } = await invoke(
		"sentry trace logs demo/ios/a17e6b9dc5dd4a7b88f546fac733f61c --json 2>/dev/null",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows a pipeline with stderr redirected to /dev/null when every stage matches an allow rule", async () => {
	const projectDirectory = createProject(["sentry trace logs *", "head *"]);
	const { result, selectCalls } = await invoke(
		"sentry trace logs demo/ios/a17e6b9dc5dd4a7b88f546fac733f61c --json 2>/dev/null | head -100",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("prompts for commands on both sides of a pipeline containing a redirection", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"unapproved-search DerivedData 2>/dev/null | unapproved-head -100",
		projectDirectory,
		["Yes", "No"],
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 2);
	assert.match(
		selectCalls[0].message,
		/unapproved-search DerivedData 2>\/dev\/null/,
	);
	assert.match(selectCalls[1].message, /unapproved-head -100/);
});

test("allows mkdir and mv with literal paths inside the working directory", async () => {
	const cwd = createEmptyProject();
	fs.writeFileSync(path.join(cwd, "source.txt"), "source");
	fs.mkdirSync(path.join(cwd, "destination"));
	for (const command of [
		"mkdir output",
		"mkdir -pv nested/output other",
		'mkdir -- "directory with spaces"',
		`mkdir ${cwd}/absolute`,
		"mkdir .",
		"mv source.txt renamed.txt",
		"mv -nv source.txt destination",
		"mv -f -i -n source.txt destination",
		"mv source.txt other.txt destination",
		'mv -- "source.txt" "renamed file.txt"',
		"mv destination/source.txt .",
		`mv ${cwd}/source.txt ${cwd}/renamed.txt`,
		"mkdir output && mv source.txt output",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("requires approval for unsafe mkdir and mv even with broad allow rules", async () => {
	const cwd = createProject(["mkdir *", "mv *", "cd *"]);
	const outside = createEmptyProject();
	fs.symlinkSync(outside, path.join(cwd, "linked"));
	fs.mkdirSync(path.join(cwd, "destination"));
	fs.symlinkSync(outside, path.join(cwd, "destination", "source"));
	for (const command of [
		"mkdir ../outside",
		`mkdir ${outside}/output`,
		"mkdir local ../outside",
		"mkdir linked/output",
		"mkdir linked/../output",
		"mkdir .pi/hooks",
		"mkdir -m 777 output",
		"mkdir --mode=777 output",
		"mkdir --unknown output",
		"mkdir $OUTPUT",
		"mkdir ~/output",
		"mkdir output*",
		"mkdir ''",
		"mkdir -p",
		"mv source ../outside",
		"mv ../source destination",
		"mv source linked",
		"mv linked/source destination",
		"mv source destination",
		"mv . destination",
		"mv .pi destination",
		"mv source --target-directory=../outside",
		"mv -t ../outside source",
		"mv --backup source destination",
		"mv source destination*",
		"mv source",
		"mv source ''",
		"cd .. && mkdir output",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("allows local mkdir and mv without a UI", async () => {
	const cwd = createEmptyProject();
	for (const command of ["mkdir -p output", "mv source destination"]) {
		const result = await createHandler()(
			{ toolName: "bash", input: { command } },
			{ cwd, hasUI: false },
		);
		assert.equal(result, undefined, command);
	}
});

test("prompts only for the unsafe stage after a local mkdir", async () => {
	const cwd = createEmptyProject();
	const { result, selectCalls } = await invoke(
		"mkdir output && mv source ../outside",
		cwd,
	);
	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /mv source/);
});

test("directory-changing compounds preserve explicit deny precedence", async () => {
	const cwd = createEmptyProject();
	writePiPermissions(cwd, { deny: ["Bash(mkdir *)"] });
	const { result, selectCalls } = await invoke("cd .. && mkdir output", cwd);
	assert.deepEqual(result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(mkdir *)"',
	});
	assert.deepEqual(selectCalls, []);
});

test("requires approval when a prior move can change later path resolution", async () => {
	const cwd = createEmptyProject();
	const outside = createEmptyProject();
	fs.mkdirSync(path.join(cwd, "source"));
	fs.symlinkSync(outside, path.join(cwd, "source", "linked"));
	const { result, selectCalls } = await invoke(
		"mv source destination && mkdir destination/linked/output",
		cwd,
	);
	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("explicit deny rules override local mkdir and mv defaults", async () => {
	const cwd = createEmptyProject();
	writePiPermissions(cwd, { deny: ["Bash(mkdir *)", "Bash(mv *)"] });
	for (const command of ["mkdir output", "mv source destination"]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.ok((result as { block: boolean }).block, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

describe("mktemp default permissions", () => {
	for (const command of [
		"mktemp -d /tmp/sentry-pr9841.XXXXXX",
		"mktemp /tmp/file.XXXXXX",
		`'mktemp' --directory -- "/tmp/work.XXXXXX"`,
	]) {
		test(`allows a literal /tmp template: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"mktemp",
		"mktemp -d",
		"mktemp -d relative.XXXXXX",
		"mktemp -d /var/tmp/work.XXXXXX",
		"mktemp -d /tmp/../work.XXXXXX",
		"mktemp -d /tmp/nested/work.XXXXXX",
		"mktemp -d /tmp/work",
		"mktemp -d /tmp/*.XXXXXX",
		"mktemp -d /tmp/$PREFIX.XXXXXX",
		"mktemp -d /tmp/{one,two}.XXXXXX",
		"mktemp -u /tmp/work.XXXXXX",
		"mktemp -t work /tmp/work.XXXXXX",
		"mktemp --tmpdir=/tmp /tmp/work.XXXXXX",
		"mktemp --directory=true /tmp/work.XXXXXX",
		"mktemp -d -d /tmp/work.XXXXXX",
		"mktemp --unknown /tmp/work.XXXXXX",
		"mktemp @args /tmp/work.XXXXXX",
		"mktemp /tmp/work.XXXXXX /tmp/other.XXXXXX",
		`'mktemp' -d /tmp/nested/work.XXXXXX`,
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["*"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the unsafe stage in a compound command", async () => {
		const { result, selectCalls } = await invoke(
			"mktemp -d /tmp/work.XXXXXX && mktemp -d /tmp/nested/work.XXXXXX",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(
			selectCalls[0].message,
			/mktemp -d \/tmp\/nested\/work\.XXXXXX/,
		);
	});

	test("explicit denies override safe mktemp defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(mktemp *)"] });
		const { result, selectCalls } = await invoke(
			`'mktemp' -d '/tmp/work.XXXXXX'`,
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(mktemp *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

test("allows an allowlisted command to redirect output to a new project file", async () => {
	const projectDirectory = createProject([
		"/Applications/Blender.app/Contents/MacOS/Blender *",
	]);
	const { result, selectCalls } = await invoke(
		"/Applications/Blender.app/Contents/MacOS/Blender --background --factory-startup --python asset_generators/models/coastal_rock_v1/build_asset.py > tmp/coastal_rock/build.log 2>&1",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("blocks a redirected command when its executable command matches a deny rule", async () => {
	const projectDirectory = createProject(["render-tool *"]);
	writePiPermissions(projectDirectory, {
		deny: ["Bash(render-tool run)"],
	});

	const { result, selectCalls } = await invoke(
		"render-tool run > build.log",
		projectDirectory,
	);

	assert.deepEqual(result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(render-tool run)"',
	});
	assert.deepEqual(selectCalls, []);
});

test("allows appending to an existing Git-ignored project file", async () => {
	const projectDirectory = createProject(["render-tool *"]);
	execFileSync("git", ["init", "--quiet"], { cwd: projectDirectory });
	fs.writeFileSync(path.join(projectDirectory, ".gitignore"), "tmp/\n");
	fs.mkdirSync(path.join(projectDirectory, "tmp"));
	fs.writeFileSync(path.join(projectDirectory, "tmp", "build log.txt"), "old");

	const { result, selectCalls } = await invoke(
		'render-tool run >> "tmp/build log.txt"',
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("requires approval before redirecting over an existing unignored file", async () => {
	const projectDirectory = createProject(["grep *"]);
	fs.writeFileSync(path.join(projectDirectory, "errors.log"), "existing log");
	const { result, selectCalls } = await invoke(
		"grep value file 2>errors.log",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("requires approval for hidden output paths", async () => {
	const projectDirectory = createProject(["render-tool *"]);

	for (const command of [
		"render-tool run > .build.log",
		"render-tool run > output/.cache/build.log",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("allows output redirection to new and existing files in /tmp", async () => {
	const projectDirectory = createProject([]);
	const outputDirectory = createEmptyProject("/tmp");
	fs.writeFileSync(path.join(outputDirectory, "existing.log"), "old");

	for (const command of [
		`echo value > ${outputDirectory}/new.log`,
		`echo value > ${fs.realpathSync(outputDirectory)}/canonical.log`,
		`echo value >> "${outputDirectory}/existing.log"`,
		`echo value > "${outputDirectory}/nested/new log.txt" 2>&1`,
		`echo value | head -1 > ${outputDirectory}/pipeline.log`,
		`echo value > ${path.relative(projectDirectory, outputDirectory)}/relative.log`,
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("allows workflow inspection through yq and jq with output redirected to /tmp", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		`yq eval-all -o=json -I=0 '{"file": filename, "env": .env, "jobs": .jobs}' .github/workflows/*.yml | jq -s '[.[] | {file, env, jobs: (.jobs | to_entries | map({id: .key, env: .value.env, uses: .value.uses, with: .value.with, matrix: .value.strategy.matrix, steps: [.value.steps[]? | select(.run != null) | {name, env, run}]}))}]' > /tmp/sentry-all-workflows.json`,
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows yq output formats without treating option values as flags", async () => {
	const cwd = createProject([]);
	for (const command of [
		"yq eval-all -o=json -I=0 '.' input.yml",
		"yq ea -ojson -I0 '.' input.yml",
		"yq eval -o json -p ini '.' input.yml",
		"yq -pini -fprocess -ojson '.' input.yml",
		"yq e -Pojson '.' input.yml",
		"yq -o='json' -o=ini '.' input.yml",
		"yq --output-format=json --indent=0 '.' input.yml",
	]) {
		const { result, selectCalls } = await invoke(command, cwd);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("keeps unsafe yq options behind approval even with broad allow rules", async () => {
	for (const cwd of [createProject([]), createProject(["yq *"])]) {
		for (const command of [
			"yq -o=json -i '.' input.yml",
			"yq -o json -i '.' input.yml",
			"yq -o=ini -o=json -i '.' input.yml",
			"yq -Pio=json '.' input.yml",
			"yq -o=json -s '.name' input.yml",
			"yq -Pso=json '.' input.yml",
			"yq -o=json --inplace=true '.' input.yml",
			"yq -o=json --split-exp='.name' input.yml",
			"yq -o=json --split-exp-file=split.yq '.' input.yml",
			"yq -o=json --security-enable-system-operator 'system(\"id\")' input.yml",
		]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(
				result,
				{ block: true, reason: "Blocked by user" },
				command,
			);
			assert.equal(selectCalls.length, 1, command);
		}
	}
});

test("prompts only for the unsafe stage after read-only yq inspection", async () => {
	const { result, selectCalls } = await invoke(
		"yq -o=json '.' input.yml | yq -i '.' output.yml",
		createProject([]),
	);
	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /yq -i/);
});

test("preserves explicit deny precedence for read-only yq inspection", async () => {
	const cwd = createProject([]);
	writePiPermissions(cwd, { deny: ["Bash(yq *)"] });
	const { result, selectCalls } = await invoke("yq -o=json '.' input.yml", cwd);
	assert.deepEqual(result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(yq *)"',
	});
	assert.deepEqual(selectCalls, []);
});

test("allows an allowlisted make test with output redirected to /tmp", async () => {
	const projectDirectory = createProject(["make test"]);
	const { result, selectCalls } = await invoke(
		"make test > /tmp/test.log 2>&1",
		projectDirectory,
	);
	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("allows /tmp output redirection without a UI", async () => {
	const projectDirectory = createProject([]);
	const outputDirectory = createEmptyProject("/tmp");
	const result = await createHandler()(
		{
			toolName: "bash",
			input: { command: `echo value > ${outputDirectory}/new.log` },
		},
		{ cwd: projectDirectory, hasUI: false },
	);
	assert.equal(result, undefined);
});

test("requires approval for unsafe output targets within /tmp", async () => {
	const projectDirectory = createProject([]);
	const outputDirectory = createEmptyProject("/tmp");
	const sourcePath = path.join(projectDirectory, "source.txt");
	fs.writeFileSync(sourcePath, "source");
	fs.symlinkSync(sourcePath, path.join(outputDirectory, "symlink.log"));
	fs.symlinkSync(projectDirectory, path.join(outputDirectory, "linked"));
	fs.linkSync(sourcePath, path.join(outputDirectory, "hardlink.log"));

	for (const target of [
		`${outputDirectory}/symlink.log`,
		`${outputDirectory}/linked/new.log`,
		`${outputDirectory}/hardlink.log`,
		outputDirectory,
		`${outputDirectory}/.hidden.log`,
	]) {
		const { result, selectCalls } = await invoke(
			`echo value > ${target}`,
			projectDirectory,
		);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			target,
		);
		assert.equal(selectCalls.length, 1, target);
	}
});

test("preserves command approval and deny rules for /tmp output", async () => {
	const projectDirectory = createProject([]);
	const outputDirectory = createEmptyProject("/tmp");
	writePiPermissions(projectDirectory, { deny: ["Bash(echo denied)"] });

	for (const command of [
		`unapproved-tool > ${outputDirectory}/new.log`,
		`echo value > ${outputDirectory}/new.log && unapproved-tool`,
		`rm file > ${outputDirectory}/new.log`,
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}

	const { result, selectCalls } = await invoke(
		`echo denied > ${outputDirectory}/new.log`,
		projectDirectory,
	);
	assert.deepEqual(result, {
		block: true,
		reason: 'Bash command matches deny rule "Bash(echo denied)"',
	});
	assert.deepEqual(selectCalls, []);
});

test("requires approval for output paths outside the project and /tmp", async () => {
	const projectDirectory = createProject(["render-tool *"]);

	for (const target of [
		path.relative(projectDirectory, "/etc/outside.log"),
		"/etc/outside.log",
		"/tmp-other/outside.log",
		"/tmp/../outside.log",
	]) {
		const command = `render-tool run > ${target}`;
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("requires approval when an output path traverses a symbolic link", async () => {
	const projectDirectory = createProject(["render-tool *"]);
	const outsideDirectory = createEmptyProject();
	fs.symlinkSync(outsideDirectory, path.join(projectDirectory, "output"));

	const { result, selectCalls } = await invoke(
		"render-tool run > output/build.log",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("requires approval when an ignored output is a hard link", async () => {
	const projectDirectory = createProject(["render-tool *"]);
	execFileSync("git", ["init", "--quiet"], { cwd: projectDirectory });
	fs.writeFileSync(path.join(projectDirectory, ".gitignore"), "tmp/\n");
	fs.writeFileSync(path.join(projectDirectory, "source.txt"), "source");
	fs.mkdirSync(path.join(projectDirectory, "tmp"));
	fs.linkSync(
		path.join(projectDirectory, "source.txt"),
		path.join(projectDirectory, "tmp", "build.log"),
	);

	const { result, selectCalls } = await invoke(
		"render-tool run > tmp/build.log",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("requires approval for a dynamic output path", async () => {
	const projectDirectory = createProject(["render-tool *"]);
	const { result, selectCalls } = await invoke(
		'render-tool run > "$LOG_PATH"',
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.deepEqual(selectCalls[0].options, ["Yes", "No"]);
});

test("suggests a permission rule without a safe output redirection", async () => {
	const projectDirectory = createProject([]);
	const command = "render-tool run --fast > build.log";
	const saveChoice = "Yes, and don’t ask again for: render-tool run --fast *";

	const { result, selectCalls } = await invoke(
		command,
		projectDirectory,
		[saveChoice],
		"render-tool run *",
	);

	assert.equal(result, undefined);
	assert.equal(selectCalls.length, 1);
	assert.deepEqual(selectCalls[0].options, [
		"Yes",
		saveChoice,
		"Allow for this session",
		"No",
	]);
	assert.doesNotMatch(selectCalls[0].options[1], /> build\.log/);
});

test("prompts without an amend option when a pipeline stage requires approval because of a redirection", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"cat package.json | jq '.name' > .output.txt",
		projectDirectory,
		["No"],
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /jq '.name' > .output.txt/);
	assert.deepEqual(selectCalls[0].options, ["Yes", "No"]);
	assert.doesNotMatch(selectCalls[0].message, /amend/);
});

test("prompts without an amend option for unsupported shell syntax", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"echo $(date)",
		projectDirectory,
		["No"],
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.deepEqual(selectCalls[0].options, ["Yes", "No"]);
});

test("serializes approval dialogs from concurrent Bash calls", async () => {
	const projectDirectory = createProject([]);
	const handler = createHandler();
	let resolveFirstChoice = (_choice: string): void => {
		throw new Error("First choice resolver is not initialized");
	};
	let resolveSecondChoice = (_choice: string): void => {
		throw new Error("Second choice resolver is not initialized");
	};
	let firstPrompted = (): void => {
		throw new Error("First prompt resolver is not initialized");
	};
	let secondPrompted = (): void => {
		throw new Error("Second prompt resolver is not initialized");
	};
	let secondPromptCount = 0;
	const firstChoice = new Promise<string>((resolve) => {
		resolveFirstChoice = resolve;
	});
	const secondChoice = new Promise<string>((resolve) => {
		resolveSecondChoice = resolve;
	});
	const firstPrompt = new Promise<void>((resolve) => {
		firstPrompted = resolve;
	});
	const secondPrompt = new Promise<void>((resolve) => {
		secondPrompted = resolve;
	});

	const first = handler(
		{ toolName: "bash", input: { command: "unapproved-first" } },
		{
			cwd: projectDirectory,
			hasUI: true,
			ui: {
				select: async () => {
					firstPrompted();
					return firstChoice;
				},
			},
		},
	);
	await firstPrompt;

	const second = handler(
		{ toolName: "bash", input: { command: "unapproved-second" } },
		{
			cwd: projectDirectory,
			hasUI: true,
			ui: {
				select: async () => {
					secondPromptCount++;
					secondPrompted();
					return secondChoice;
				},
			},
		},
	);
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(secondPromptCount, 0);

	resolveFirstChoice("Yes");
	assert.equal(await first, undefined);
	await secondPrompt;

	resolveSecondChoice("No");
	assert.deepEqual(await second, { block: true, reason: "Blocked by user" });
});

test("blocks gh pr create despite a matching allow rule", async () => {
	const projectDirectory = createProject(["gh *"]);
	const { result, selectCalls } = await invoke(
		'gh pr create --title "New feature" --body "Details"',
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /gh pr create/);
});

test("blocks gh pr create after global flags", async () => {
	const projectDirectory = createProject(["gh *"]);
	const { result, selectCalls } = await invoke(
		"gh pr create -R owner/repo --fill",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("allows gh pr view despite gh mutations being blocked", async () => {
	const projectDirectory = createProject(["gh *"]);
	const { result, selectCalls } = await invoke(
		"gh pr view 123 --json title",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("blocks rm despite a matching allow rule", async () => {
	const projectDirectory = createProject(["rm *"]);
	const { result, selectCalls } = await invoke(
		"rm -rf build",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].message, /rm -rf build/);
});

test("blocks git reset and git clean despite a matching allow rule", async () => {
	const projectDirectory = createProject(["git *"]);

	for (const command of ["git reset --hard HEAD~1", "git clean -fd"]) {
		const { result, selectCalls } = await invoke(command, projectDirectory, [
			"No",
		]);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("auto-allows a built-in safe command without any project allow rule", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"cat Sources/Sentry/SentryClient.m",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("permission checks finish for long literal words ending in shell expansions", () => {
	const cwd = createProject(["actionlint:*", "clang-format:*"]);
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
				import permissionsExtension from ${JSON.stringify(new URL("../extensions/permissions.ts", import.meta.url).href)};
				Object.defineProperty(process, "platform", { value: "linux" });
				let handler;
				permissionsExtension({ on(name, callback) {
					if (name === "tool_call") handler = callback;
				} });
				const results = [];
				for (const command of JSON.parse(process.argv[2])) {
					const result = await handler(
						{ toolName: "bash", input: { command } },
						{ cwd: process.argv[1], hasUI: false },
					);
					results.push(result ?? null);
				}
				console.log(JSON.stringify(results));
			`,
			cwd,
			JSON.stringify([
				"rg -n -i 'helper|subprocess' Targets/AppTests/Sources/AudioEngine/AppCapture*",
				"actionlint Targets/AppTests/Sources/AudioEngine/AppCapture*",
				"clang-format Targets/AppTests/Sources/AudioEngine/AppCapture*",
				"git branch --list Targets/AppTests/Sources/AudioEngine/AppCapture*",
			]),
		],
		{
			encoding: "utf8",
			// A blocked event loop cannot honor a test or Promise timeout.
			timeout: 5_000,
			killSignal: "SIGKILL",
		},
	);
	const [search, ...expansions] = JSON.parse(output);
	assert.equal(search, null);
	for (const result of expansions) {
		assert.equal(result.block, true);
	}
}, 10_000);

test("Bash permission workers run without locally installed Pi dependencies", () => {
	const cwd = createEmptyProject();
	const extensionDirectory = path.join(cwd, "extensions");
	fs.cpSync(path.resolve("extensions"), extensionDirectory, {
		recursive: true,
	});
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
				import { checkBashPermissions } from ${JSON.stringify(pathToFileURL(path.join(extensionDirectory, "bash-permission-check.ts")).href)};
				const results = [];
				for (const command of ["pwd", "clang-format -i source.cpp"]) {
					results.push(await checkBashPermissions({
						command, cwd: process.argv[1], allowRules: ["pwd", "clang-format:*"],
						denyRules: [], sessionRules: [],
					}));
				}
				results.push(await checkBashPermissions({
					command: "pwd", cwd: process.argv[1], allowRules: ["pwd"],
					denyRules: ["pwd"], sessionRules: [],
				}));
				console.log(JSON.stringify(results));
			`,
			cwd,
		],
		{ encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" },
	);
	const [safe, unsafe, denied] = JSON.parse(output);
	assert.equal(safe.commands[0].allowed, true);
	assert.equal(unsafe.commands[0].allowed, false);
	assert.equal(denied.deniedRule, "pwd");
});

test("a stuck Bash permission check reports an error and requires one-time approval", () => {
	const cwd = createProject([]);
	// This nonmatching glob causes exponential backtracking in rule matching.
	writePiPermissions(cwd, {
		deny: [`Bash(custom ${"*a".repeat(30)}b)`],
	});
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
				import permissionsExtension from ${JSON.stringify(new URL("../extensions/permissions.ts", import.meta.url).href)};
				Object.defineProperty(process, "platform", { value: "linux" });
				let handler;
				permissionsExtension({ on(name, callback) {
					if (name === "tool_call") handler = callback;
				} });
				const results = [];
				for (const choice of ["Yes", "No", undefined]) {
					const notifications = [];
					const dialogs = [];
					const result = await handler(
						{ toolName: "bash", input: { command: "custom " + "a".repeat(100) } },
						{ cwd: process.argv[1], hasUI: choice !== undefined, ui: {
							notify(message, level) { notifications.push({ message, level }); },
							async select(message, options) { dialogs.push({ message, options }); return choice; },
						} },
					);
					results.push({ result: result ?? null, notifications, dialogs });
				}
				const recovered = await handler(
					{ toolName: "bash", input: { command: "pwd" } },
					{ cwd: process.argv[1], hasUI: false },
				);
				console.log(JSON.stringify({ results, recovered: recovered ?? null }));
			`,
			cwd,
		],
		{ encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" },
	);
	const { results, recovered } = JSON.parse(output);
	assert.equal(results[0].result, null);
	assert.deepEqual(results[1].result, {
		block: true,
		reason: "Blocked by user",
	});
	for (const result of results.slice(0, 2)) {
		assert.equal(result.notifications.length, 1);
		assert.equal(result.notifications[0].level, "error");
		assert.match(result.notifications[0].message, /timed out/i);
		assert.equal(result.dialogs.length, 1);
		assert.deepEqual(result.dialogs[0].options, ["Yes", "No"]);
	}
	assert.equal(results[2].result.block, true);
	assert.match(results[2].result.reason, /timed out/i);
	assert.deepEqual(results[2].dialogs, []);
	assert.deepEqual(results[2].notifications, []);
	assert.equal(recovered, null);
}, 10_000);

describe("binary development tool permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"otool -L 'build/My App'",
		"otool -arch arm64 -hv -l app",
		"otool -s __TEXT __cstring app",
		"otool -tvV -p _main -mcpu=apple-m1 app",
		"otool --version",
		"nm -gU app",
		"nm -arch arm64 -gU app",
		"nm -arch 'arm64' -arch x86_64 -gU app",
		"nm -arch arm64 -gU /tmp/pr9722-static-verification/archive/Sentry/macosx.xcarchive/Products/Library/Frameworks/Sentry.framework/Versions/A/Sentry | grep -E '(_timeIntervalToNanoseconds|_getAbsoluteTime|_OBJC_CLASS_\\$_SentryProfilingSystemMetrics)'",
		"nm --defined-only --format=posix --radix=x app",
		"nm --arch=arm64 --arch=x86_64 -s __TEXT __text app",
		"nm -f darwin -t x -X any app",
		"ar t lib.a",
		"ar -tv 'build/My Library.a'",
		"ar -p lib.a member.o",
		"ar -t -v lib.a",
		"lipo app -info",
		"lipo -archs app",
		"lipo app -verify_arch arm64 x86_64",
		"dwarfdump --uuid 'build/My App.dSYM'",
		"dwarfdump --verify --quiet app",
		"dwarfdump --debug-info=0x10 --arch=arm64 app",
		"dwarfdump --name main --name=other --show-children app",
		"size -mlx -arch arm64 app",
		"otool -L app | head -20",
		"otool -L app > inspection.txt",
	]) {
		test(`allows read-only binary inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"ar -x lib.a",
		"ar rcs lib.a member.o",
		"ar -ts lib.a",
		"ar -t -s lib.a",
		"ar -M",
		"ar --plugin=./plugin.so -t lib.a",
		"lipo app -thin arm64 -o output",
		"lipo -info app -create -output output",
		"lipo -info app -unknown",
		"otool -unknown app",
		"otool -arch",
		"otool -s __TEXT",
		"nm --plugin=./plugin.so app",
		"nm -arch",
		"nm -arch arm64 --plugin=./plugin.so app",
		"nm -arch arm64 @options.rsp",
		"nm --format=unknown app",
		"nm --radix=x --radix=unknown app",
		"nm -s __TEXT",
		"nm @options.rsp",
		"nm '@options.rsp'",
		"nm -'plugin'=./plugin.so app",
		"nm --unknown app",
		"dwarfdump -o output app",
		"dwarfdump --verify-json=output.json app",
		"dwarfdump --uuid -o=output app",
		"dwarfdump @options.rsp",
		"dwarfdump --arch",
		"dwarfdump --unknown app",
		"size @options.rsp",
		"size --unknown app",
		"otool $FLAGS app",
		"nm *.o",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: Test literal shell expansion, not JavaScript interpolation.
		"ar t ${ARCHIVE}",
		"lipo -info build/{one,two}",
		"dwarfdump --uuid $(get-file)",
		"otool -L app > /etc/pi-binary-inspection-output",
	]) {
		for (const broad of [false, true]) {
			test(`requires approval${broad ? " despite broad rules" : ""}: ${command}`, async () => {
				const cwd = createProject(
					broad
						? ["otool:*", "nm:*", "ar:*", "lipo:*", "dwarfdump:*", "size:*"]
						: [],
				);
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	for (const command of [
		"otool -L app && ar -x lib.a",
		"nm -arch arm64 -gU app && ar -x lib.a",
	]) {
		test(`prompts only for the mutating archive stage: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
			assert.match(selectCalls[0].message, /ar -x lib.a/);
		});
	}

	for (const tool of ["otool", "nm", "ar", "lipo", "dwarfdump", "size"]) {
		test(`explicit deny overrides ${tool} inspection`, async () => {
			const cwd = createProject([]);
			writePiPermissions(cwd, { deny: [`Bash(${tool}:*)`] });
			const args =
				tool === "ar"
					? "t lib.a"
					: tool === "lipo"
						? "-info app"
						: tool === "nm"
							? "-arch arm64 -gU app"
							: "app";
			const { result, selectCalls } = await invoke(`${tool} ${args}`, cwd);
			assert.deepEqual(result, {
				block: true,
				reason: `Bash command matches deny rule "Bash(${tool}:*)"`,
			});
			assert.deepEqual(selectCalls, []);
		});
	}
});

describe("git staging and switching defaults", () => {
	for (const command of [
		"git add file.txt",
		"git add 'file with spaces.txt' second.txt",
		"git add -- -file.txt",
		"git add .",
		"git add -A",
		"git add --all --verbose",
		"git add -u",
		"git add --intent-to-add file.txt",
		"git -C 'another repo' add --dry-run file.txt",
		"git switch feature",
		"git switch -",
		"git switch -c feature",
		"git switch --create=feature main",
		"git switch --detach HEAD",
		"git -C repo switch --no-guess --quiet feature",
		"git -C repository switch log",
		"git add file.txt && git switch feature",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"git add --force ignored.env",
		"git add -f ignored.env",
		"git add --edit file.txt",
		"git add -p file.txt",
		"git add --pathspec-from-file=args",
		"git add --unknown file.txt",
		"git add @args",
		"git add $FILES",
		"git add *.txt",
		"git -c core.sshCommand=evil add file.txt",
		"git switch --discard-changes feature",
		"git switch -f feature",
		"git switch -C feature",
		"git switch --force-create=feature",
		"git switch --ignore-other-worktrees feature",
		"git switch --recurse-submodules feature",
		"git switch --merge feature",
		"git switch --unknown feature",
		"git switch --create= feature",
		"git switch -c --detach",
		"git switch $BRANCH",
		"git switch @args",
		"git -c core.hooksPath=/tmp/hooks switch feature",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["git *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the destructive stage", async () => {
		const { result, selectCalls } = await invoke(
			"git add file.txt && git switch --discard-changes feature",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /git switch --discard-changes/);
	});

	for (const command of ["git add file.txt", "git switch feature"]) {
		test(`explicit denies override defaults: ${command}`, async () => {
			const cwd = createEmptyProject();
			writePiPermissions(cwd, { deny: ["Bash(git *)"] });
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(result, {
				block: true,
				reason: 'Bash command matches deny rule "Bash(git *)"',
			});
			assert.deepEqual(selectCalls, []);
		});
	}
});

describe("xcrun inspection wrappers", () => {
	for (const command of [
		"xcrun nm -gU app",
		"xcrun dwarfdump --uuid 'My App.dSYM'",
		"xcrun otool -L app",
		"xcrun ar t lib.a",
		"xcrun lipo -archs app",
		"xcrun size -mlx app",
		"xcrun clang-format --dry-run --Werror main.c",
		"xcrun codesign -dv app",
		"xcrun plutil -lint Info.plist",
		"xcrun --sdk macosx27.2 nm -gU app",
		'"xcrun" --sdk "iphoneos" "nm" -gU app',
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"xcrun nm --unknown app",
		"xcrun nm '@args'",
		"xcrun dwarfdump --verify-json=out.json app",
		"xcrun dwarfdump --name --uuid app",
		"xcrun otool *.o",
		"xcrun ar -x lib.a",
		"xcrun lipo -thin arm64 -output out app",
		"xcrun size @args",
		"xcrun clang-format -i main.c",
		"xcrun codesign -s identity app",
		"xcrun plutil -convert xml1 Info.plist",
		"xcrun --sdk /tmp/custom.sdk nm -gU app",
		"xcrun --sdk=macosx nm -gU app",
		"xcrun --sdk macosx --sdk macosx nm -gU app",
		"xcrun --toolchain Custom nm -gU app",
		"xcrun --kill-cache nm -gU app",
		"xcrun --run nm -gU app",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["xcrun *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("only prompts for the unsafe stage without a custom rule", async () => {
		const { result, selectCalls } = await invoke(
			"xcrun nm app && xcrun swift build",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /xcrun swift build/);
	});

	test("explicit denies override wrapped inspection defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(xcrun nm *)"] });
		const { result, selectCalls } = await invoke('xcrun "nm" app', cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(xcrun nm *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("xcrun devicectl list permissions", () => {
	for (const command of [
		"xcrun devicectl list devices",
		"xcrun devicectl list devices --json-output -",
		"xcrun devicectl list devices -j /dev/stdout --timeout=5",
		"xcrun devicectl list audioDevices --json-output='/dev/fd/1'",
		"xcrun devicectl list devices --search 'Test Device' --sort-by Name --columns 'CoreDevice ID' --hide-headers",
		"xcrun devicectl list plugins --quiet --omit-deprecated-fields-in-json",
		"xcrun devicectl list preferredDDI --platform iOS",
		"xcrun --sdk iphoneos 'devicectl' 'list' devices --json-output=-",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"xcrun devicectl device process launch --device device-id com.example.app",
		"xcrun devicectl list",
		"xcrun devicectl list unknown",
		"xcrun devicectl list devices --json-output results.json",
		"xcrun devicectl list devices --json-output=- --json-output=/tmp/results.json",
		"xcrun devicectl list devices -j result.json",
		"xcrun devicectl list devices --json-output /dev/stderr",
		"xcrun devicectl list devices --json-output",
		"xcrun devicectl list devices --log-output=devicectl.log",
		"xcrun devicectl list devices -l devicectl.log",
		"xcrun devicectl list devices --filter 'Name CONTAINS iphone'",
		"xcrun devicectl list devices --unknown",
		"xcrun devicectl list devices --search $DEVICE",
		"xcrun devicectl list devices --search @args",
		"xcrun --toolchain Custom devicectl list devices",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["xcrun *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the stage that writes to a file", async () => {
		const { result, selectCalls } = await invoke(
			"xcrun devicectl list devices -j - && xcrun devicectl list devices -j results.json",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /-j results\.json/);
	});

	test("explicit denies override device listing defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(xcrun devicectl list *)"] });
		const { result, selectCalls } = await invoke(
			'xcrun "devicectl" list devices',
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(xcrun devicectl list *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("non-destructive Git fetch permissions", () => {
	for (const command of [
		"git fetch",
		"git fetch origin",
		"git 'fetch' 'origin' 'main'",
		"git -C 'My Project' fetch origin main",
		"git fetch --all --prune --tags",
		"git fetch -pv origin",
		"git fetch --multiple origin upstream",
		"git fetch -m origin upstream",
		"git fetch origin main release",
		"git fetch origin main:refs/remotes/origin/main",
		"git fetch origin '+refs/heads/*:refs/remotes/origin/*'",
		"git fetch https://example.com/repo.git main",
		"git fetch git@example.com:repo.git main",
		"git fetch ../repo main",
		"git fetch --depth 1 --depth=2 --deepen=10 origin",
		"git fetch --shallow-since=2025-01-01 --shallow-exclude main origin",
		"git fetch --unshallow --update-shallow origin",
		"git fetch --dry-run --atomic --no-tags --no-prune origin",
		"git fetch --recurse-submodules=on-demand --jobs 4 origin",
		"git fetch --no-recurse-submodules --no-auto-maintenance --no-write-fetch-head origin",
		"git fetch --prefetch --refetch --show-forced-updates --ipv4 origin",
		"git fetch -- origin main",
		"git fetch origin && git status --short",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"git fetch --force origin",
		"git fetch -pf origin",
		"git fetch --update-head-ok origin",
		"git fetch -u origin",
		"git fetch --prune-tags origin",
		"git fetch -P origin",
		"git fetch origin main:main",
		"git fetch origin main:refs/heads/main",
		"git fetch --multiple origin --no-multiple main:refs/heads/main",
		"git fetch -m origin --no-multiple main:refs/tags/local",
		"git fetch origin +main:refs/heads/main",
		"git fetch origin main:refs/tags/local",
		"git fetch origin main:refs/stash",
		"git fetch origin tag v1",
		"git fetch --refmap=main:refs/heads/main origin",
		"git fetch --stdin origin",
		"git fetch --upload-pack='sh script' origin",
		"git fetch --upload-pack sh --upload-pack git-upload-pack origin",
		"git fetch --server-option=unknown origin",
		"git fetch ext::command",
		"git fetch custom://example.com/repo",
		"git -c core.sshCommand=command fetch origin",
		"git --config-env=core.sshCommand=COMMAND fetch origin",
		"git fetch --unknown origin",
		"git fetch --depth origin",
		"git fetch --jobs=-1 origin",
		"git fetch --recurse-submodules=unknown origin",
		"git fetch @args",
		"git fetch $REMOTE",
		"git fetch origin $REFSPEC",
		"git fetch origin refs/heads/*",
		"git fetch -- origin --force",
	]) {
		test(`requires approval even with broad rules: ${command}`, async () => {
			for (const cwd of [createEmptyProject(), createProject(["git *"])]) {
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			}
		});
	}

	test("prompts only for the destructive stage after fetching", async () => {
		const { result, selectCalls } = await invoke(
			"git fetch origin && git fetch --force origin",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /git fetch --force origin/);
	});

	test("explicit denies override fetch defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(git fetch *)"] });
		const { result, selectCalls } = await invoke("git 'fetch' origin", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(git fetch *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("xcrun xcresulttool inspection permissions", () => {
	for (const command of [
		"xcrun xcresulttool --version",
		"xcrun xcresulttool help export attachments",
		"xcrun xcresulttool get --legacy --path 'My Tests.xcresult' --format json",
		"xcrun xcresulttool get object --legacy --path=run.xcresult --id '0~abc'",
		"xcrun xcresulttool get test-results summary --path run.xcresult --compact",
		"xcrun xcresulttool get test-results summary --path .build/hal/continuity-34E2BB21-5E0F-43E6-A3E4-C8A4831DA9B1/Results.xcresult --format json",
		"xcrun xcresulttool get test-results summary --path='My Tests.xcresult' --format=json --format 'json'",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format json | head -20",
		"xcrun xcresulttool get test-results tests --path run.xcresult",
		"xcrun xcresulttool get test-results activities --path run.xcresult --test-id 'ExampleTests/testExample()'",
		"xcrun xcresulttool get test-results insights --path run.xcresult --schema --schema-version=0.5.0",
		"xcrun xcresulttool get test-results metrics --path run.xcresult",
		"xcrun xcresulttool get build-results --path run.xcresult",
		"xcrun xcresulttool get content-availability --path run.xcresult",
		"xcrun xcresulttool get log --type console --path run.xcresult",
		"xcrun xcresulttool metadata get --path run.xcresult",
		"xcrun xcresulttool graph --legacy --path run.xcresult --version 3.53",
		"xcrun xcresulttool formatDescription --legacy --hash",
		"xcrun xcresulttool formatDescription get --legacy --format markdown",
		"xcrun xcresulttool formatDescription diff --legacy --format text first.json second.json",
		"xcrun --sdk macosx 'xcresulttool' compare run.xcresult --baseline-path baseline.xcresult --summary",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"xcrun xcresulttool merge --output-path=merged.xcresult first.xcresult second.xcresult",
		"xcrun xcresulttool metadata addExternalLocation --path run.xcresult --identifier ref --link example",
		"xcrun xcresulttool get attachments --path run.xcresult",
		"xcrun xcresulttool get test-results unknown --path run.xcresult",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format json --format raw",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format $FORMAT",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format @args",
		"xcrun xcresulttool get test-results summary --path run.xcresult --format json --output-path out.json",
		"xcrun xcresulttool get log --path run.xcresult --output-path=log.txt",
		"xcrun xcresulttool get log --path run.xcresult --type console --type=unknown",
		"xcrun xcresulttool get log --path --compact",
		"xcrun xcresulttool get log --path '@args'",
		"xcrun xcresulttool get log --path *.xcresult",
		"xcrun xcresulttool get log --path $BUNDLE",
		"xcrun xcresulttool graph --path=run.xcresult --output=graph.txt",
		"xcrun xcresulttool compare run.xcresult --baseline-path baseline.xcresult --external-diff",
		"xcrun --toolchain Custom xcresulttool metadata get --path run.xcresult",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["xcrun *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the unsupported export stage", async () => {
		const { result, selectCalls } = await invoke(
			"xcrun xcresulttool get build-results --path run.xcresult && xcrun xcresulttool export object --path run.xcresult --output-path out",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /xcresulttool export/);
	});

	test("explicit denies override xcresulttool inspection defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(xcrun xcresulttool get *)"] });
		const { result, selectCalls } = await invoke(
			'xcrun "xcresulttool" get log --path run.xcresult',
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(xcrun xcresulttool get *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("xcresulttool attachment export permissions", () => {
	for (const command of [
		"xcrun xcresulttool export attachments --path .build/screenshots/captures/59f77d79-8ca2-4a09-b904-541b5174264b/en-US.xcresult --output-path /tmp/audiopatch-store-first-captures",
		"xcrun xcresulttool export attachments --path=run.xcresult --output-path=/tmp/attachments",
		"xcrun --sdk macosx 'xcresulttool' export attachments --path 'My Tests.xcresult' --output-path '/tmp/My Captures' --test-id 'Tests/testExample()' --only-failures --filter '*.png'",
		"xcrun xcresulttool export attachments --path run.xcresult --path=other.xcresult --output-path out --output-path=other --schema --schema-version=0.5.0",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path out && xcrun xcresulttool get build-results --path run.xcresult",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"xcrun xcresulttool export object --path run.xcresult --output-path out",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path out --unknown",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path out --output-path=",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path --only-failures",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path out @args",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path '$OUTPUT' --filter @args",
		"xcrun xcresulttool export attachments --path $BUNDLE --output-path out",
		"xcrun xcresulttool export attachments --path *.xcresult --output-path out",
		"xcrun xcresulttool export attachments --path run.xcresult --output-path out --filter *.png",
		"xcrun --toolchain Custom xcresulttool export attachments --path run.xcresult --output-path out",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["xcrun *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the unsafe stage after an attachment export", async () => {
		const { result, selectCalls } = await invoke(
			"xcrun xcresulttool export attachments --path run.xcresult --output-path out && xcrun xcresulttool merge --output-path merged.xcresult run.xcresult",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /xcresulttool merge/);
	});

	test("explicit denies override attachment export defaults", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(xcrun xcresulttool export *)"] });
		const { result, selectCalls } = await invoke(
			'xcrun "xcresulttool" export attachments --path run.xcresult --output-path out',
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason:
				'Bash command matches deny rule "Bash(xcrun xcresulttool export *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("actionlint default permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"actionlint",
		"actionlint -help",
		"actionlint --help",
		"actionlint -h",
		"actionlint --version",
		"actionlint -version",
		"actionlint .github/workflows/ci.yml '.github/workflows/release job.yml'",
		"actionlint -",
		"actionlint -color -no-color -oneline -debug -verbose",
		"actionlint --color=false --oneline=true",
		"actionlint -config-file .github/actionlint.yaml -ignore SC2016 -ignore=SC2086",
		"actionlint -format '{{json .}}' .github/workflows/ci.yml",
		"actionlint --format='{{range .}}{{.Message}}{{end}}'",
		"actionlint -stdin-filename .github/workflows/ci.yml -",
		"actionlint -shellcheck= -pyflakes=",
		"actionlint -shellcheck '' -pyflakes \"\"",
		"actionlint --shellcheck=shellcheck --pyflakes pyflakes",
		"actionlint -- -workflow.yml",
		"cat .github/workflows/ci.yml | actionlint - | head -20",
	]) {
		test(`automatically allows read-only linting: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"actionlint -init-config",
		"actionlint --init-config=true",
		"actionlint -oneline -init-config",
		"actionlint -'init-config'",
		"actionlint -shellcheck ./custom-tool",
		"actionlint --shellcheck=./custom-tool",
		"actionlint -pyflakes ./custom-tool",
		"actionlint --pyflakes=./custom-tool",
		"actionlint -shellcheck shellcheck -shellcheck ./custom-tool",
		"actionlint -pyflakes=pyflakes -pyflakes=./custom-tool",
		"actionlint -shel'lcheck'=./custom-tool",
		"actionlint -unknown",
		"actionlint -config-file",
		"actionlint -format",
		"actionlint -shellcheck",
		"actionlint -pyflakes",
		"actionlint $ACTIONLINT_FLAGS",
		"actionlint *",
		"actionlint .github/workflows/{ci,release}.yml",
		'actionlint "$(custom-tool)"',
		"actionlint `custom-tool`",
		"actionlint > .github/actionlint.yaml",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite a broad rule" : ""}: ${command}`, async () => {
				const cwd = createProject(broadRule ? ["actionlint:*"] : []);
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only skips safe actionlint stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"actionlint -oneline && actionlint -init-config",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /actionlint -init-config/);
	});

	test("explicit denies override read-only actionlint defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(actionlint:*)"] });
		const { result, selectCalls } = await invoke("actionlint -oneline", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(actionlint:*)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("shellcheck default permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"shellcheck",
		"shellcheck --help",
		"shellcheck -V",
		"shellcheck --version",
		"shellcheck --list-optional",
		"shellcheck script.sh 'Script File.sh'",
		"shellcheck -",
		"shellcheck --norc --check-sourced --external-sources script.sh",
		"shellcheck -ax script.sh",
		"shellcheck -s bash -S warning -f json script.sh",
		"shellcheck -sbash -Swarning -fjson script.sh",
		"shellcheck --shell=bash --severity=style --format=diff script.sh",
		"shellcheck -e SC2086,SC2046 -i 1000,2000 -eSC2016 script.sh",
		"shellcheck --exclude=SC2086 --include=SC2046 script.sh",
		"shellcheck -o all --enable=check-unassigned-uppercase script.sh",
		"shellcheck -P SCRIPTDIR:./lib --source-path=./scripts script.sh",
		"shellcheck --rcfile '.config/shellcheck rc' --norc script.sh",
		"shellcheck --extended-analysis=false --wiki-link-count=0 script.sh",
		"shellcheck -W3 -Cauto script.sh",
		"shellcheck -C --color --color=never script.sh",
		"shellcheck --format checkstyle --format=gcc script.sh",
		"shellcheck -- -script.sh",
		"cat script.sh | shellcheck -s bash - | head -20",
	]) {
		test(`automatically allows read-only analysis: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"shellcheck --unknown script.sh",
		"shellcheck --help --unknown",
		"shellcheck --output=report.json script.sh",
		"shellcheck -'unknown' script.sh",
		"shellcheck --format",
		"shellcheck -s",
		"shellcheck --rcfile",
		"shellcheck --shell=unknown script.sh",
		"shellcheck -f json --format=unknown script.sh",
		"shellcheck --color=unknown script.sh",
		"shellcheck --extended-analysis=unknown script.sh",
		"shellcheck -W --unknown script.sh",
		"shellcheck --rcfile=--unknown script.sh",
		"shellcheck @arguments.txt",
		"shellcheck '@arguments.txt'",
		"shellcheck --rcfile @arguments.txt script.sh",
		"shellcheck $SHELLCHECK_FLAGS script.sh",
		"shellcheck *.sh",
		"shellcheck scripts/{one,two}.sh",
		'shellcheck "$(custom-tool)"',
		"shellcheck `custom-tool`",
		"shellcheck script.sh > .shellcheck-report.json",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite a broad rule" : ""}: ${command}`, async () => {
				const cwd = createProject(broadRule ? ["shellcheck:*"] : []);
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only skips safe shellcheck stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"shellcheck --format=diff script.sh | git apply",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /git apply/);
	});

	test("explicit denies override read-only shellcheck defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(shellcheck:*)"] });
		const { result, selectCalls } = await invoke("shellcheck script.sh", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(shellcheck:*)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("clang-format default permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"clang-format",
		"clang-format --help",
		"clang-format --help-hidden",
		"clang-format --help-list",
		"clang-format --help-list-hidden",
		"clang-format --version",
		"clang-format source.cpp 'Source File.m'",
		"clang-format --dry-run --Werror source.cpp",
		"clang-format -n -Wno-error=unknown source.cpp",
		"clang-format --dump-config --style=LLVM",
		"clang-format -style=file:config/clang-format.yaml source.cpp",
		"clang-format --style='{BasedOnStyle: LLVM, IndentWidth: 4}' source.cpp",
		"clang-format --fallback-style=none --assume-filename=source.cpp",
		"clang-format --output-replacements-xml --cursor=10 source.cpp",
		"clang-format --offset 10 --length 20 --offset=40 --length=5 source.cpp",
		"clang-format --lines=1:10 --lines 20:30 source.cpp",
		"clang-format --files sources.txt --verbose",
		"clang-format --fail-on-incomplete-format --ferror-limit=10 source.cpp",
		"clang-format --qualifier-alignment=Left --sort-includes=false source.cpp",
		"cat source.cpp | clang-format --style=Google | head -20",
	]) {
		test(`automatically allows stdout formatting and inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"clang-format -i source.cpp",
		"clang-format --i source.cpp",
		"clang-format -i=true source.cpp",
		"clang-format --dry-run -i source.cpp",
		"clang-format --style=LLVM -'i' source.cpp",
		"clang-format @arguments.txt",
		"clang-format '@arguments.txt'",
		"clang-format --dry-run @arguments.txt",
		"clang-format --style @arguments.txt source.cpp",
		"clang-format --assume-filename @arguments.txt",
		"clang-format --unknown source.cpp",
		"clang-format --style",
		"clang-format --files",
		"clang-format $FORMAT_FLAGS source.cpp",
		"clang-format *",
		"clang-format source.{cpp,h}",
		'clang-format "$(custom-tool)"',
		"clang-format `custom-tool`",
		"clang-format source.cpp > .clang-format",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite a broad rule" : ""}: ${command}`, async () => {
				const cwd = createProject(broadRule ? ["clang-format:*"] : []);
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only skips safe formatter stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"clang-format --dry-run source.cpp && clang-format -i source.cpp",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /clang-format -i source.cpp/);
	});

	test("explicit denies override read-only clang-format defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(clang-format:*)"] });
		const { result, selectCalls } = await invoke("clang-format --version", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(clang-format:*)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("plutil and xmllint default permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"plutil -help",
		"plutil Info.plist",
		"plutil -lint -s Info.plist 'Other Info.plist'",
		"plutil -p -- Info.plist -convert",
		"plutil -lint -",
		"plutil -type CFBundleIdentifier Info.plist",
		"plutil -extract CFBundleIdentifier raw -expect string -n Info.plist",
		"plutil -extract CFBundleIdentifier raw Info.plist",
		"plutil -extract Settings json -o - -r Info.plist",
		"plutil -extract Settings xml1 -o - Info.plist",
		"plutil -convert json -o - -r Info.plist",
		"plutil -convert xml1 -o - Info.plist",
		"plutil -convert binary1 -o - Info.plist",
		"plutil -convert swift -o - Info.plist",
		"plutil -convert objc -o - Info.plist",
		"plutil -convert json -o - -o '-' Info.plist",
		"plutil -'convert' json -o '-' Info.plist",
		"xmllint --help",
		"xmllint --version",
		"xmllint document.xml",
		"xmllint --noout --nonet document.xml 'Other Document.xml'",
		"xmllint --format --encode UTF-8 document.xml",
		"xmllint --xpath 'string(/root/name)' document.xml",
		"xmllint -xpath 'count(//item)' document.xml",
		"xmllint --pretty 1 --noblanks --nocdata document.xml",
		"xmllint --recover --html --xmlout document.html",
		"xmllint --nocatalogs --nsclean --dropdtd document.xml",
		"xmllint --format --output - document.xml",
		"xmllint -format -o - --output - document.xml",
		"cat document.xml | xmllint --noout -",
		"plutil -convert xml1 -o - Info.plist | xmllint --format -",
	]) {
		test(`automatically allows read-only plist/XML operations: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"plutil -convert json Info.plist",
		"plutil -convert json -o output.json Info.plist",
		"plutil -convert json -o output.json -o - Info.plist",
		"plutil -convert json -o - -o output.json Info.plist",
		"plutil -convert json -o=- Info.plist",
		"plutil -convert json -o - -e json Info.plist",
		"plutil -convert objc -o - -header Info.plist",
		"plutil -extract Settings json Info.plist",
		"plutil -extract Settings xml1 Info.plist",
		"plutil -extract Settings binary1 Info.plist",
		"plutil -extract Name raw -o output.txt Info.plist",
		"plutil -insert Name -string value Info.plist",
		"plutil -replace Name -string value -o - Info.plist",
		"plutil -remove Name -o - Info.plist",
		"plutil -create xml1 Info.plist",
		"plutil -lint -convert json Info.plist",
		"plutil -p Info.plist -remove Name",
		"plutil -convert json -o - -convert xml1 Info.plist",
		"plutil -extract Name raw -remove Name Info.plist",
		"plutil -extract Name",
		"plutil -convert json -o",
		"plutil -type",
		"plutil --unknown Info.plist",
		"plutil -p @options.rsp",
		"plutil -p $PLUTIL_OPTIONS",
		"plutil -p *",
		"plutil -p Info.{plist,json}",
		"xmllint --output output.xml document.xml",
		"xmllint -o output.xml document.xml",
		"xmllint --output output.xml -o - document.xml",
		"xmllint -o - --output output.xml document.xml",
		"xmllint --output=- document.xml",
		"xmllint --o - document.xml",
		"xmllint --format -'noent' document.xml",
		"xmllint --xpath '@options.rsp' document.xml",
		"xmllint --noout --noout --shell document.xml",
		"xmllint --shell document.xml",
		"xmllint -shell document.xml",
		"xmllint --noent document.xml",
		"xmllint --nonet --noent document.xml",
		"xmllint --loaddtd document.xml",
		"xmllint --dtdattr document.xml",
		"xmllint --valid document.xml",
		"xmllint --postvalid document.xml",
		"xmllint --dtdvalid https://example.com/schema.dtd document.xml",
		"xmllint --schema schema.xsd document.xml",
		"xmllint --relaxng schema.rng document.xml",
		"xmllint --schematron schema.sch document.xml",
		"xmllint --xinclude document.xml",
		"xmllint --noxincludenode document.xml",
		"xmllint --c14n document.xml",
		"xmllint --c14n11 document.xml",
		"xmllint --exc-c14n document.xml",
		"xmllint --path /private document.xml",
		"xmllint --catalogs document.xml",
		"xmllint --huge document.xml",
		"xmllint --unknown document.xml",
		"xmllint --xpath",
		"xmllint --format=true document.xml",
		"xmllint --format @options.rsp",
		"xmllint --format $XML_OPTIONS document.xml",
		"xmllint --format *.xml",
		"xmllint --format https://example.com/document.xml",
		'xmllint --format "$(custom-tool)"',
		"xmllint --format document.xml > /etc/output.xml",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite broad rules" : ""}: ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(broadRule ? ["plutil:*", "xmllint:*"] : []),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	for (const [safe, unsafe] of [
		["plutil -convert json -o - Info.plist", "plutil -convert json Info.plist"],
		["xmllint --noout document.xml", "xmllint --shell document.xml"],
	]) {
		test(`only prompts for the unsafe compound stage: ${unsafe}`, async () => {
			const { result, selectCalls } = await invoke(
				`${safe} && ${unsafe}`,
				createProject([]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
			assert.ok(selectCalls[0].message.includes(unsafe));
		});
	}

	for (const command of [
		"plutil -p Info.plist",
		"xmllint --noout document.xml",
	]) {
		test(`explicit denies override safe defaults: ${command}`, async () => {
			const cwd = createProject([]);
			const rule = `Bash(${command.split(" ")[0]}:*)`;
			writePiPermissions(cwd, { deny: [rule] });
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(result, {
				block: true,
				reason: `Bash command matches deny rule "${rule}"`,
			});
			assert.deepEqual(selectCalls, []);
		});
	}
});

describe("macOS default inspection permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"col -b",
		"colrm 1 4",
		"column -t report.txt",
		"expand -t 4 source.txt",
		"unexpand -a source.txt",
		"fold -w 100 source.txt",
		"paste first.txt second.txt",
		"join first.txt second.txt",
		"rev source.txt",
		"readlink -f link",
		"du -sh Sources",
		"df -h",
		"cksum archive.zip",
		"sum archive.zip",
		"sw_vers -productVersion",
		"getconf ARG_MAX",
		"pagesize",
		"uptime",
		"vm_stat",
		"id -u",
		"groups",
		"whoami",
		"uuidgen",
		"size AppBinary",
		"arch",
		"ps",
		"ps aux",
		"ps -ef",
		"ps -p 123,456 -o pid,ppid,comm",
		"lipo -info AppBinary",
		"lipo -archs 'App Binary'",
		"lipo -detailed_info AppBinary",
		"plutil -p Info.plist",
		"plutil -lint -- Info.plist Other.plist",
		"ps aux | col -b | column -t",
	]) {
		test(`auto-allows low-risk macOS inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"arch -arm64 custom-tool",
		"arch custom-tool",
		"ps -E",
		"ps auxE",
		"ps e",
		"ps -o pid -E",
		"ps -p $PROCESS_OPTIONS",
		"lipo -create AppBinary -output CombinedBinary",
		"lipo -info AppBinary -create -output CombinedBinary",
		"lipo -archs $LIPO_OPTIONS",
		"lipo -info *",
		"lipo -info -'create' AppBinary",
		"plutil -convert json Info.plist",
		"plutil -p Info.plist -convert json",
		"plutil -lint Info.plist -remove key",
		"plutil -p $PLUTIL_OPTIONS",
		"plutil -p *",
		"plutil -p -'convert' json Info.plist",
		"man ps",
		"man -P custom-tool ps",
		"ps aux | custom-tool",
	]) {
		test(`keeps unsafe or uncontrolled inspection behind approval: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}
});

describe("process and manual inspection patterns from agent history", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"pgrep node",
		"pgrep -fl 'node|vitest'",
		"pgrep -af 'coding-agent'",
		"pgrep -f 'node .*server'",
		"pgrep -x node",
		"pgrep -l -u 501 node",
		"pgrep -P 123,456 node",
		"pgrep -- '-worker'",
		"ps -axo pid,ppid,command",
		"ps -axo pid,ppid,etime,state,command",
		"ps -axo pid,ppid,stat,command",
		"ps -Ao pid,pcpu,comm",
		"ps -axo pid,lstart,args",
		"ps -eo pid,ppid,etime,args",
		"ps -p 123 -o pid,ppid,command",
		"man -P cat ps",
		"man -P cat 3 openpty",
		"man -P cat pgrep ps",
		"man -w ps",
		"man -w 3 openpty",
		"pgrep -fl node | head -20",
		"ps -axo pid,ppid,command | grep node",
		"sed -n '35,60p' source.ts",
		"sed -n '900,950p' source.ts",
		"sed -n '165,194p'",
		"sed -n '165p'",
		"sed -n '38,63p;238,276p;374,397p'",
		"sed -n '1p;3,5p' source.ts",
		'sed -n "1p;3,5p" source.ts',
		"cat source.ts | sed -n '1p;3,5p'",
		"man -P cat ps | col -b | sed -n '1,180p'",
		"cat source.ts | sed -n '1,260p'",
	]) {
		test(`allows safe inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"sed -n '1p;3p;w output.txt'",
		"sed -n '1p;3p;e id'",
		"sed -n '1p;3p' -i source.ts",
		"sed -n '1p;3p' --unknown",
		"sed -n '1p;3p' -e 'e id'",
		"sed -n '1p;3p' -f script.sed",
		"sed -n '1p;3p' -n -i source.ts",
		"sed -n '1p;3p' --in-place=backup source.ts",
		'sed -n "1p;$RANGE"',
	]) {
		test(`requires approval even with a broad sed rule: ${command}`, async () => {
			for (const cwd of [createEmptyProject(), createProject(["sed *"])]) {
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			}
		});
	}

	test("prompts only for the unsafe stage after numeric sed print ranges", async () => {
		const { result, selectCalls } = await invoke(
			"sed -n '1p;3p' source.ts | custom-tool",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.ok(selectCalls[0].message.includes("custom-tool"));
		assert.ok(!selectCalls[0].message.includes("sed -n"));
	});

	test("explicit deny overrides safe numeric sed print ranges", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(sed:*)"] });
		const { result, selectCalls } = await invoke("sed -n '1p;3p'", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(sed:*)"',
		});
		assert.deepEqual(selectCalls, []);
	});

	for (const command of [
		"sed -n",
		"sed -n '165,194p' -i",
		"sed -n '165,194p;w output.txt'",
		"sed -n 'e id'",
		"cat source.ts | sed -n '1,260p' | custom-tool",
		"sed -n '/<LaunchAction/,/<\\/LaunchAction>/p' scheme.xml",
		"pgrep -F custom.pid",
		"pgrep --unknown node",
		"pgrep -u custom-user node",
		"pgrep -P $PID node",
		'pgrep -f "$PATTERN"',
		'pgrep -f "$(custom-tool)"',
		"pgrep -f node | custom-tool",
		"pkill -f node",
		"ps -axo pid,env",
		"ps -axo pid,command -E",
		"ps -axEo pid,command",
		"ps -axo $FIELDS",
		"ps -axo pid,command | custom-tool",
		"man ps",
		"man -P custom-tool ps",
		"man -P 'cat; custom-tool' ps",
		"man -P cat -P custom-tool ps",
		"man -P cat -M ./manuals ps",
		"man -P cat ./custom.1",
		"man -P cat -t ps",
		"man -P cat $TOPIC",
		"man -w ./custom.1",
		"man -P cat ps | custom-tool",
	]) {
		test(`requires approval for uncontrolled inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	for (const separator of ["\n", ";", "&&", "||", "|"]) {
		test(`does not hide command separators after a single-quoted backslash: ${JSON.stringify(separator)}`, async () => {
			const cwd = createProject([]);
			writePiPermissions(cwd, { deny: ["Bash(custom-tool:*)"] });
			const command = `pgrep -- 'x\\'${separator}custom-tool${separator}'a\\'`;
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(result, {
				block: true,
				reason: 'Bash command matches deny rule "Bash(custom-tool:*)"',
			});
			assert.deepEqual(selectCalls, []);
		});
	}

	test("does not hide unsafe redirections after a single-quoted backslash", async () => {
		const { result, selectCalls } = await invoke(
			"pgrep 'x\\' > .env 'a\\'",
			createProject(["pgrep:*"]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.equal(
			selectCalls[0].options.some((option) => option.startsWith("Yes, and")),
			false,
		);
	});

	test("requires approval for single-quoted inspection patterns containing backslashes", async () => {
		const { result, selectCalls } = await invoke(
			"pgrep -f 'node\\.js'",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
	});

	for (const command of [
		"pgrep $'node'",
		"pgrep $'x\\' ; custom-tool ; \\'x'",
		"pgrep $'node' > .env",
	]) {
		test(`requires whole-command approval for unsupported ANSI-C quoting: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["pgrep:*"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
			assert.ok(selectCalls[0].message.includes(command));
			assert.deepEqual(selectCalls[0].options, ["Yes", "No"]);
		});
	}

	test("configured denies override built-in process and manual inspection", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, {
			deny: ["Bash(pgrep:*)", "Bash(ps:*)", "Bash(man:*)"],
		});
		for (const command of [
			"pgrep -fl node",
			"ps -axo pid,command",
			"man -P cat ps",
		]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.equal((result as { block: boolean }).block, true);
			assert.deepEqual(selectCalls, []);
		}
	});
});

describe("CLI inspection permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("auto-allows manual pages with a fixed noninteractive pager", async () => {
		const projectDirectory = createProject([]);
		for (const command of [
			"man -P cat ps",
			"man -P cat 2 stat",
			"man -P cat man | head -20",
		]) {
			const { result, selectCalls } = await invoke(command, projectDirectory);
			assert.equal(result, undefined, command);
			assert.deepEqual(selectCalls, [], command);
		}
	});

	test("keeps unsafe manual-page options behind approval even with a broad rule", async () => {
		const projectDirectory = createProject(["man *"]);
		for (const command of [
			"man ps",
			"man -P custom-tool ps",
			"man -P cat -M ./docs ps",
			"man -P cat ../../docs/ps.1",
			"man -P cat ps -P custom-tool",
		]) {
			const { result, selectCalls } = await invoke(command, projectDirectory);
			assert.deepEqual(
				result,
				{ block: true, reason: "Blocked by user" },
				command,
			);
			assert.equal(selectCalls.length, 1, command);
		}
	});

	test("auto-allows listing local and remote branches with a pattern", async () => {
		const projectDirectory = createProject([]);
		const { result, selectCalls } = await invoke(
			"git branch -a --list '*permission*'",
			projectDirectory,
		);

		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	});

	test("auto-allows inspecting the GitHub login", async () => {
		const projectDirectory = createProject([]);
		const { result, selectCalls } = await invoke(
			"gh api user --jq '.login'",
			projectDirectory,
		);

		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	});

	test("auto-allows GET-only GitHub and Sentry API inspection", async () => {
		const projectDirectory = createProject([]);
		for (const command of [
			"gh api repos/{owner}/{repo}/issues --jq '.[].title'",
			"gh api -X GET repos/{owner}/{repo}/pulls --paginate",
			"sentry api organizations/ --json",
			"sentry api issues/123/ --method GET --fields id,title",
		]) {
			const { result, selectCalls } = await invoke(command, projectDirectory);
			assert.equal(result, undefined, command);
			assert.deepEqual(selectCalls, [], command);
		}
	});

	test("keeps mutating or ambiguous API commands behind approval even with broad rules", async () => {
		const projectDirectory = createProject(["gh api *", "sentry api *"]);
		for (const command of [
			"gh api repos/{owner}/{repo}/issues -f title=test",
			"gh api repos/{owner}/{repo}/issues --method=POST",
			"gh api repos/{owner}/{repo}/issues -XPOST",
			"gh api repos/{owner}/{repo}/issues --input payload.json",
			"gh api graphql",
			"gh api /graphql",
			"gh api /graphql?query=query",
			"gh api user -X POST --help",
			"gh api user --hostname example.com",
			"sentry api issues/123/ --method PUT",
			'sentry api issues/123/ -d \'{"status":"resolved"}\'',
			"sentry api issues/123/ --field status=resolved",
			"sentry api issues/123/ --input payload.json",
			"sentry api https://example.com/api/0/issues/123/",
		]) {
			const { result, selectCalls } = await invoke(command, projectDirectory);
			assert.deepEqual(
				result,
				{ block: true, reason: "Blocked by user" },
				command,
			);
			assert.equal(selectCalls.length, 1, command);
		}
	});

	test("keeps modified branch and API inspection commands behind approval", async () => {
		const projectDirectory = createProject([]);
		for (const command of [
			"git branch -a --list '*permission*' -d topic",
			"gh api user --jq '.login' -X PATCH",
		]) {
			const { result, selectCalls } = await invoke(command, projectDirectory);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		}
	});
});

describe("documented short and long option aliases", () => {
	for (const command of [
		"gh -h",
		"gh --help",
		...[
			"api",
			"auth",
			"cache",
			"gist",
			"issue",
			"label",
			"org",
			"pr",
			"project",
			"release",
			"repo",
			"ruleset",
			"run",
			"search",
			"status",
			"workflow",
		].flatMap((resource) => [`gh ${resource} -h`, `gh ${resource} --help`]),
		"gh pr create -h",
		"gh api user -h",
		...["", " pr", " workflows", " agent", " agent skills"].flatMap(
			(subcommand) => [`gh kit${subcommand} -h`, `gh kit${subcommand} --help`],
		),
		"apple-docs -h",
		"apple-docs --help",
		"apple-docs types -h",
		"apple-docs types --help",
		"sentry issue resolve -h",
		"sentry issue resolve --help",
		"sentry api -h",
		"sentry api organizations/ -h",
		"clang-format -h",
		"clang-format --help",
		"sentry cli import -n",
		"sentry cli import --dry-run",
		"sed -E 's/a/b/' file",
		"sed -r 's/a/b/' file",
		"git branch -h",
		"git remote -h",
		"git tag -h",
		"git config -h",
		"git branch -l '*permission*'",
		"git branch --list '*permission*'",
		"git branch --all -l",
		"git branch -v -v",
		"git remote -vv",
		"git tag -l 'v*'",
		"git tag --list 'v*'",
		"git config -l",
		"git config --list",
		"git config -l --show-origin",
		"git config -l -f 'config with spaces'",
		"git config --list --file='config with spaces'",
		"gh api user -i",
		"gh api user --include",
		"gh api user --method=GET --jq='.login'",
		"gh api user -XGET -q.login",
		"gh api user -X=GET -q=.login -i=true",
		"gh api user --method GET -X GET --include=true",
		"sentry api organizations/ --method=GET --fields=id,name",
		// Prefix-based inspection rules already accept either spelling.
		"rg -n pattern .",
		"rg --line-number pattern .",
		"grep -i pattern file",
		"grep --ignore-case pattern file",
		"sort -r file",
		"sort --reverse file",
		"gh pr list -L 5",
		"gh pr list --limit=5",
		"xcrun simctl runtime list -j",
		"xcrun simctl runtime list --json",
		"actionlint -version",
		"actionlint --version",
		"clang-format -n file.cpp",
		"clang-format --dry-run file.cpp",
		"codesign -d app",
		"codesign --display app",
	]) {
		test(`automatically allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"gh kit pr -h --unknown",
		"gh custom-extension -h",
		"gh api user --method=POST",
		"gh api user -XPOST",
		"gh api user --method=GET -X DELETE",
		"gh api user --jq=.login --input=@payload",
		"gh api user --include=unknown",
		"gh api user --method=GET --unknown",
		"sentry api organizations/ --method=GET --method=DELETE",
		"sentry api user -X POST -h",
		"sentry local run arbitrary-command -h",
		"sentry local run arbitrary-command --help",
		"sentry local run -- arbitrary-command -h",
		"sentry monitor run arbitrary-command -h",
		"sentry monitor run nightly -- arbitrary-command -h",
		"sentry issue resolve -- -h",
		"sentry cli import -n --unknown",
		"sentry cli import -n --dry-run=false",
		"sed -r 's/a/b/w output' file",
		"sed -r -i.bak 's/a/b/' file",
		"git tag -l --delete v1",
		"git tag -l --message=message v1",
		"git tag -l --unknown",
		"git tag --format -l v1",
		"git branch --help",
		"git remote --help",
		"git tag --help",
		"git config --help",
		"git branch -h --delete topic",
		"git remote -h update",
		"git tag -h --delete v1",
		"git config -h --unset user.name",
		"git config -l --unset user.name",
		"git config -l --edit",
		"git config -l --unknown",
		"git config -l --file",
		"git config -l @options",
		"clang-format -h @options",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite a broad rule" : ""}: ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(
						broadRule
							? ["gh *", "sentry *", "git *", "clang-format *", "sed *"]
							: [],
					),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only prompts for a non-inspection stage after short help", async () => {
		const { result, selectCalls } = await invoke(
			"gh kit agent skills -h && clang-format -h && custom-tool run",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.ok(selectCalls[0].message.includes("custom-tool run"));
	});

	test("explicit denies override newly supported aliases", async () => {
		for (const command of [
			"gh kit pr -h",
			"sentry issue resolve -h",
			"clang-format -h",
			"git tag -l",
			"git config -l",
			"gh api user -i",
		]) {
			const cwd = createProject([]);
			writePiPermissions(cwd, { deny: [`Bash(${command})`] });
			const { result, selectCalls } = await invoke(command, cwd);
			assert.equal((result as { block: boolean }).block, true);
			assert.match((result as { reason: string }).reason, /matches deny rule/);
			assert.deepEqual(selectCalls, []);
		}
	});
});

describe("long-option Git inspection permissions", () => {
	for (const command of [
		"git branch --all --list",
		"git branch --all --list '*permission*'",
		"git branch --all --list --all --sort=-committerdate",
		'git branch "--all" "--list" "*permission*"',
		"git branch --list --all",
		"git branch -a --list",
		"git branch -vv",
		"git branch --verbose --verbose",
		"git branch --verbose --verbose --all",
		"git remote -v",
		"git remote --verbose",
		"git remote --verbose --verbose",
		"git remote --verbose show -n origin",
	]) {
		test(`automatically allows ${command} without project rules`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"git branch --all --list --delete topic",
		"git branch --all --list --force",
		"git branch --all --list --track=direct topic",
		"git branch --all --list --set-upstream-to=origin/main topic",
		"git branch --all --list --unknown",
		"git branch --all --list --all=true",
		"git branch --all --list --sort",
		"git branch --format -l topic",
		"git branch --contains -l topic",
		"git branch --all --list --abbrev=invalid",
		"git branch --all --list --sort=-committerdate --edit-description",
		"git branch --all --list @options",
		"git branch --verbose --verbose topic",
		"git remote --verbose add upstream https://example.com/repo.git",
		"git remote -v remove origin",
		"git remote --verbose update",
		"git remote --verbose --unknown",
		"git remote --verbose=true",
		"git remote --verbose @options",
		"git remote --verbose show --unknown origin",
		"git branch --all --list $FLAGS",
		'git branch --all --list "$FLAGS"',
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite a broad rule" : ""}: ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(broadRule ? ["git *"] : []),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only prompts for the unsafe stage of a compound command", async () => {
		const { result, selectCalls } = await invoke(
			"git branch --all --list && git remote --verbose && git remote --verbose update",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.ok(selectCalls[0].message.includes("git remote --verbose update"));
	});

	test("explicit deny rules override long-option defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, {
			deny: ["Bash(git branch:*)", "Bash(git remote:*)"],
		});
		for (const command of ["git branch --all --list", "git remote --verbose"]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.equal((result as { block: boolean }).block, true);
			assert.match((result as { reason: string }).reason, /matches deny rule/);
			assert.deepEqual(selectCalls, []);
		}
	});
});

test("auto-allows built-in read-only git without any project allow rule", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"git status --short",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

for (const command of [
	"git -C repository diff",
	"git -C /tmp/repository diff --stat",
	"git -C repository log",
	"git -C 'repository with spaces' log --oneline -5",
	"git -C repository status",
	'git -C "repository with spaces" status --short',
]) {
	test(`auto-allows ${command} without a project rule`, async () => {
		const { result, selectCalls } = await invoke(command, createProject([]));
		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	});
}

for (const command of [
	"git -C repository checkout diff",
	"git -C repository switch --discard-changes log",
	"git -C repository branch status",
	"git -C repository -c core.pager=custom log",
	"git -C repository push origin main",
	"git -C repository\\ diff checkout",
	"git -C repository diff && custom-tool run",
]) {
	test(`keeps ${command} behind approval`, async () => {
		const { result, selectCalls } = await invoke(command, createProject([]));
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
	});
}

describe("additional git -C inspection defaults", () => {
	for (const command of [
		"git -C repository show --no-textconv --no-show-signature --format=medium HEAD",
		"git -C repository show --no-textconv --no-show-signature --oneline --stat HEAD",
		"git -C 'repository with spaces' rev-parse --show-toplevel",
		"git -C repository rev-parse --short=8 HEAD",
		"git -C repository ls-files --stage -- src",
		"git -C repository describe --tags --always HEAD",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	const show =
		"git -C repository show --no-textconv --no-show-signature --format=medium";
	for (const command of [
		"git -C repository show HEAD",
		"git -C repository show --no-textconv --no-show-signature HEAD",
		"git -C repository show HEAD\u00a0--no-textconv --no-show-signature --format=medium",
		`${show} --output=out.patch HEAD`,
		`${show} --ext-diff HEAD`,
		`${show} --textconv HEAD`,
		`${show} --textcon HEAD`,
		`${show} --show-signature HEAD`,
		`${show} --format=%G? HEAD`,
		`${show} --format='%G?' HEAD`,
		`${show} --remerge-diff HEAD`,
		"git -C repository describe --dirty=local",
		"git -C repository describe --broken",
		"git -C repository rev-parse --help",
		"git -C repository ls-files --unknown",
		"git -C repository ls-files @args",
		"git -C repository ls-files *",
		"git -C repository -c core.pager=custom show HEAD",
	]) {
		test(`keeps ${command} behind approval despite a broad rule`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["git *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the unapproved stage", async () => {
		const { result, selectCalls } = await invoke(
			"git -C repository ls-files && git -C repository describe --dirty",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /describe --dirty/);
	});

	test("preserves explicit denies", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(git -C repository ls-files *)"] });
		const { result, selectCalls } = await invoke(
			"git -C repository ls-files",
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason:
				'Bash command matches deny rule "Bash(git -C repository ls-files *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("Git reference, attribute, and object inspection defaults", () => {
	for (const prefix of ["git", `git -C 'repository with spaces'`]) {
		for (const args of [
			"check-ref-format --branch feature/example",
			"check-ref-format --normalize --allow-onelevel refs/heads/example",
			"check-attr --all -- 'file with spaces'",
			"check-attr --source=HEAD diff -- src",
			"count-objects -vH",
			"name-rev --name-only --refs='refs/heads/*' HEAD",
			"cat-file -p 'HEAD:file with spaces'",
			"cat-file -t HEAD",
			"cat-file blob HEAD:README.md",
			"cat-file --batch-check='%(objecttype) %(objectsize)' -Z",
			"mv -vn -- 'old file' 'new file'",
			"mv --dry-run old new",
		]) {
			const command = `${prefix} ${args}`;
			test(`auto-allows ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createEmptyProject(),
				);
				assert.equal(result, undefined);
				assert.deepEqual(selectCalls, []);
			});
		}
	}

	for (const command of [
		"git check-ref-format --help",
		"git -C repository check-attr --unknown -- src",
		"git check-attr diff @args",
		"git -C repository check-attr diff src/*",
		"git check-attr --source --all -- src",
		"git count-objects --output=report.txt",
		"git count-objects -- unexpected",
		"git name-rev --refs --unknown HEAD",
		"git name-rev --refs= HEAD",
		"git --paginate name-rev HEAD",
		"git -C repository -c core.pager=custom count-objects",
		`git -C repository 'name-rev' '--h'elp`,
		"git cat-file --filters HEAD:file",
		"git cat-file --filt HEAD:file",
		"git cat-file --batch --textconv",
		"git cat-file --filter HEAD:file",
		"git cat-file --batch-all-objects --batch",
		"git cat-file --unknown HEAD",
		"git cat-file -p @args",
		'git cat-file -p "$object"',
		"git --paginate cat-file -p HEAD",
		"git mv old new",
		"git mv -nf old new",
		"git mv --dry-run --no-dry-run old new",
		"git mv -- old --dry-run",
		"git mv --dry-run --unknown old new",
		"git mv --dry-run @args new",
		"git -C repository mv --dry-run src/* new",
	]) {
		test(`keeps ${command} behind approval despite a broad rule`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["git *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test.each([
		["git count-objects -v", "git name-rev --unknown HEAD"],
		["git cat-file -p HEAD", "git mv old new"],
	])("prompts only for the unapproved stage after %s", async (safe, unsafe) => {
		const { result, selectCalls } = await invoke(
			`${safe} && ${unsafe}`,
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.ok(selectCalls[0].message.includes(unsafe));
	});

	test.each([
		["count-objects", "-v"],
		["cat-file", "-p HEAD"],
		["mv", "--dry-run old new"],
	])("preserves explicit denies for git %s", async (subcommand, args) => {
		const cwd = createEmptyProject();
		const rule = `Bash(git ${subcommand} *)`;
		writePiPermissions(cwd, { deny: [rule] });
		const { result, selectCalls } = await invoke(
			`git ${subcommand} ${args}`,
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason: `Bash command matches deny rule "${rule}"`,
		});
		assert.deepEqual(selectCalls, []);
	});
});

test("auto-allows git range-diff without a project rule", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"git range-diff main~2..main main~1..HEAD",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

describe("GitHub repository listing defaults", () => {
	for (const command of [
		"gh repo list",
		"gh repo ls cli",
		"gh repo list my-org --limit 25 --visibility=public --source --no-archived=true",
		"gh repo list --topic typescript --topic=test --archived=false --fork=false",
		"gh repo ls cli -L10 -lGo --json name,url",
		"gh repo list cli --json name -t '{{range .}}{{.name}}{{end}}'",
		`g'h' r'epo' l's' cli --json=nameWithOwner`,
		"gh repo list --help=true",
	]) {
		test(`auto-allows ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createEmptyProject(),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"gh repo list --unknown",
		"gh repo list --limit --archived",
		"gh repo list --limit=10 --limit=all",
		"gh repo list --archived=false --archived=maybe",
		"gh repo list --visibility=unlisted",
		"gh repo list --json=",
		"gh repo list --output=results.json",
		"gh repo list --json name --jq '.[] | .name'",
		"gh repo list --json name --jq 'env'",
		"gh repo ls --json name -qenv",
		"gh repo list cli @args",
		"gh repo list cli other-org",
		"gh repo list $OWNER",
		"gh repo list *",
	]) {
		test(`requires approval despite broad rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(
				command,
				createProject(["gh *"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("prompts only for the unapproved stage", async () => {
		const { result, selectCalls } = await invoke(
			"gh repo list cli && gh repo list --json name --jq env",
			createEmptyProject(),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /--jq env/);
	});

	test("preserves explicit denies for the alias", async () => {
		const cwd = createEmptyProject();
		writePiPermissions(cwd, { deny: ["Bash(gh repo ls *)"] });
		const { result, selectCalls } = await invoke('gh repo "ls" cli', cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(gh repo ls *)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("GitHub stack permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"gh stack",
		"gh stack --help",
		"gh stack -h",
		"gh stack --version",
		"gh stack -v",
		"gh stack help",
		"gh stack help sync",
		"gh stack view",
		"gh stack view --short",
		"gh stack view -s",
		"gh stack view --json",
		"gh stack view --short --json",
		"g'h' st'a'ck v'ie'w --j's'on",
		'"g"h "st"a"ck" view --json',
		"gh ''stack'' view",
		"gh sta\\\nck view --json",
		'gh "sta\\\nck" view --json',
		...[
			"add",
			"checkout",
			"init",
			"modify",
			"unstack",
			"view",
			"link",
			"merge",
			"push",
			"rebase",
			"submit",
			"sync",
			"bottom",
			"down",
			"switch",
			"top",
			"trunk",
			"up",
			"alias",
			"feedback",
		].flatMap((subcommand) =>
			["--help", "-h"].map((flag) => `gh stack ${subcommand} ${flag}`),
		),
	]) {
		test(`automatically allows inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"gh stack init topic",
		"gh stack add topic",
		"gh stack add -Am 'Commit all changes' topic",
		"gh stack checkout topic",
		"gh stack modify",
		"gh stack unstack",
		"gh stack unstack --local",
		"gh stack delete",
		"gh stack link 41 42",
		"gh stack merge --yes --squash",
		"gh stack push",
		"gh stack rebase",
		"gh stack rebase --abort",
		"gh stack submit --auto",
		"gh stack sync",
		"gh stack sync --prune",
		"gh stack bottom",
		"gh stack down",
		"gh stack switch",
		"gh stack top",
		"gh stack trunk",
		"gh stack up --print-path",
		"gh stack alias",
		"gh stack feedback",
		"gh stack unknown",
		"gh stack view --output=stack.json",
		"gh stack view unexpected-operand",
		"gh stack view --json --unknown",
		"gh stack --version sync",
		"gh stack sync --prune --help",
		"gh st'a'ck sync",
		'gh st"a"ck sync',
		"g'h' stack sync",
		'"g"h stack sync',
		'"gh" "st"a"ck" sync',
		"gh sta\\\nck sync",
		'gh "sta\\\nck" sync',
		"gh stack \"v'ie'w\"",
		"gh stack 'vi\"ew'",
		"gh stack view --j's'on --unknown",
	]) {
		for (const broadRules of [false, true]) {
			test(`requires approval${broadRules ? " despite broad rules" : ""}: ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(broadRules ? ["gh *", "gh stack *"] : []),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
				assert.equal(
					selectCalls[0].options.includes("Allow for this session"),
					false,
				);
			});
		}
	}

	test("only skips read-only stack stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"gh stack view --json | jq . && gh st'a'ck sync",
			createProject(["gh *"]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /gh st'a'ck sync/);
	});

	test("allows a pipeline when every stage is read-only", async () => {
		const { result, selectCalls } = await invoke(
			"gh stack view --json | jq .",
			createProject([]),
		);
		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	});

	test("does not allow command substitution in stack inspection", async () => {
		const { result, selectCalls } = await invoke(
			"gh stack view $(gh stack sync)",
			createProject(["gh *"]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
	});

	for (const rule of [
		"Bash(gh stack *)",
		"Bash(gh stack:*)",
		"Bash(gh stack view --json)",
	]) {
		test(`explicit deny ${rule} overrides equivalent stack inspection`, async () => {
			const cwd = createProject([]);
			writePiPermissions(cwd, { deny: [rule] });
			for (const command of [
				"gh stack view --json",
				"gh st'a'ck view --json",
				"g'h' stack view --json",
				'"gh" stack view --json',
				'gh stack "view" --json',
				"gh stack view --j's'on",
				"gh sta\\\nck view --json",
				'gh "sta\\\nck" view --json',
				"gh stack view --json | jq .",
				"gh st'a'ck view --json | jq .",
				"gh st'a'ck view --json > /tmp/stack.json",
			]) {
				const { result, selectCalls } = await invoke(command, cwd);
				assert.equal(
					(result as { block: boolean } | undefined)?.block,
					true,
					command,
				);
				assert.match(
					(result as { reason: string }).reason,
					/matches deny rule/,
					command,
				);
				assert.deepEqual(selectCalls, [], command);
			}
		});
	}

	for (const rule of [
		"Bash(gh 'stack view' --json)",
		"Bash(gh stack view --json '')",
		"Bash(gh stack 'vi\"ew' --json)",
		"Bash(gh stack 'vi\\\new' --json)",
	]) {
		test(`preserves argument values when checking deny ${rule}`, async () => {
			const cwd = createProject([]);
			writePiPermissions(cwd, { deny: [rule] });
			const { result, selectCalls } = await invoke("gh stack view --json", cwd);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}
});

describe("safe signing, documentation, GitHub kit, and OpenSSL inspection", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"codesign --help",
		"codesign -dv --verbose=4 'Example App.app'",
		"codesign -dvvv App.app",
		"codesign -vv --deep --strict App.app",
		"codesign --verify --verbose App.app",
		"codesign --display --entitlements :- App.app",
		"codesign -d --entitlements - --xml App.app",
		"codesign -d --entitlements=- App.app",
		"codesign -d -r- App.app",
		"codesign --display --requirements - --file-list - App.app",
		"codesign --hosting 123",
		"codesign --validate-constraint constraint.plist",
		"security help find-generic-password",
		"security find-identity -v -p codesigning",
		"security find-certificate -a -c 'Apple Development' -p",
		"security list-keychains",
		"security list-keychains -d user",
		"security default-keychain -d system",
		"security login-keychain",
		"security show-keychain-info login.keychain-db",
		"security dump-trust-settings -d",
		"security list-smartcards",
		"security error -25300",
		"apple-docs --help",
		"apple-docs --version",
		"apple-docs help cache clean",
		"apple-docs technologies list --agent",
		"apple-docs types list --technology Foundation --agent",
		"apple-docs types search URLSession --technology Foundation --agent",
		"apple-docs types view URLSession --technology Foundation --agent --json",
		"apple-docs agent skills list",
		"apple-docs agent skills get apple-docs",
		"gh kit --help",
		"gh kit help workflows rerun",
		"gh kit pr comments --pr 123 -R owner/repo",
		"gh kit workflows logs --job 123 -R owner/repo",
		"gh kit agent skills list",
		"gh kit agent skills get gh-kit",
		"openssl help",
		"openssl version -a",
		"openssl x509 -help",
		"openssl x509 -in cert.pem -noout -text",
		"openssl x509 -inform DER -in cert.der -noout -subject -issuer -dates",
		"openssl x509 -in cert.pem -noout -fingerprint -sha256",
		"openssl x509 -in cert.pem -checkend 86400 -noout",
		"openssl x509 -in cert.pem -pubkey -noout",
		"openssl dgst -sha256 archive.zip",
		"openssl dgst -sha512 -verify public.pem -signature signature.bin archive.zip",
		"openssl verify -CAfile ca.pem -untrusted intermediate.pem cert.pem",
		"openssl x509 -in cert.pem -noout -subject | openssl dgst -sha256",
	]) {
		test(`automatically allows inspection: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"codesign --sign - App.app",
		"codesign -dvs- App.app",
		"codesign -d --sign=- App.app",
		"codesign --remove-signature App.app",
		"codesign -d --entitlements output.plist App.app",
		"codesign -d --entitlements=- --entitlements=output.plist App.app",
		"codesign -d --requirements output.txt App.app",
		"codesign -d -routput.txt App.app",
		"codesign -d --extract-certificates App.app",
		"codesign -d --extract-certificates=cert App.app",
		"codesign -d --file-list output.txt App.app",
		"codesign -d --output-detached-certificates certs.bin App.app",
		"codesign -d --entitle=output.plist App.app",
		"codesign -d -'s' - App.app",
		"security list-keychains -s login.keychain-db",
		"security list-keychains -ds user login.keychain-db",
		"security default-keychain -s login.keychain-db",
		"security login-keychain -s login.keychain-db",
		"security find-generic-password -s service -w",
		"security find-internet-password -s example.com -g",
		"security dump-keychain -d",
		"security export -t privKeys",
		"security unlock-keychain login.keychain-db",
		"security delete-certificate -c name",
		"security authorizationdb write system.login.console allow",
		"security -i",
		"apple-docs cache clean",
		"apple-docs agent skills install --all",
		"apple-docs agent skills uninstall --all --yes",
		"gh kit workflows rerun --failed --pr 123",
		"gh kit workflows cancel-all --pr 123",
		"gh kit agent skills install --all",
		"gh kit agent skills uninstall --all --yes",
		"openssl genrsa -out private.pem 2048",
		"openssl rsa -in private.pem -text",
		"openssl pkey -in private.pem -text",
		"openssl pkcs12 -in bundle.p12 -nodes",
		"openssl dgst -sha256 -out digest.txt archive.zip",
		"openssl dgst -sha256 -sign private.pem archive.zip",
		"openssl dgst -sha256 -writerand random.bin archive.zip",
		"openssl dgst -sha256 -engine custom archive.zip",
		"openssl x509 -in cert.pem -out output.pem",
		"openssl x509 -in cert.pem -signkey private.pem",
		"openssl x509 -in cert.pem -CA ca.pem -CAcreateserial",
		"openssl x509 -in cert.pem -provider ./custom.dylib",
		"openssl verify -provider-path . cert.pem",
		"openssl req -new -newkey rsa:2048 -keyout private.pem",
		"openssl s_client -connect example.com:443",
	]) {
		for (const broadRules of [false, true]) {
			test(`requires approval${broadRules ? " despite broad rules" : ""}: ${command}`, async () => {
				const cwd = createProject(
					broadRules
						? [
								"codesign *",
								"security *",
								"apple-docs *",
								"gh kit *",
								"openssl *",
							]
						: [],
				);
				const { result, selectCalls } = await invoke(command, cwd);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only skips approved inspection stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"gh kit pr comments --pr 123 && gh kit workflows rerun --failed --pr 123",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /gh kit workflows rerun/);
	});

	test("explicit denies override the new inspection variants", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, {
			deny: [
				"Bash(codesign *)",
				"Bash(security *)",
				"Bash(apple-docs *)",
				"Bash(gh kit *)",
				"Bash(openssl *)",
			],
		});
		for (const command of [
			"codesign -dv App.app",
			"security find-identity -v",
			"apple-docs technologies list --agent",
			"gh kit pr comments --pr 123",
			"openssl x509 -in cert.pem -noout -text",
		]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.equal((result as { block: boolean }).block, true);
			assert.deepEqual(selectCalls, []);
		}
	});
});

describe("bundled PR feedback permissions", () => {
	const fetch = fileURLToPath(
		new URL("../skills/fix-pr/scripts/fetch-pr-feedback.sh", import.meta.url),
	);
	const quotedFetch = JSON.stringify(fetch);
	const reply = JSON.stringify(
		path.join(path.dirname(fetch), "reply-to-feedback.sh"),
	);

	for (const args of ["", " --help", " --pr '123'"]) {
		test(`allows the bundled script with ${args || "no arguments"}`, async () => {
			const { result, selectCalls } = await invoke(
				`${quotedFetch}${args}`,
				createProject([]),
			);
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const args of [
		" --pr @notes.txt",
		" --pr $PR",
		" --pr=123",
		" --pr",
		" --pr 123 --pr 456",
		" --unknown",
		" --pr 123 > .git/config",
	]) {
		test(`requires approval even under a broad rule for ${args}`, async () => {
			const { result, selectCalls } = await invoke(
				`${quotedFetch}${args}`,
				createProject(["*"]),
			);
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	for (const command of [
		"./fetch-pr-feedback.sh --pr 123",
		"/tmp/fetch-pr-feedback.sh --pr 123",
		`bash ${quotedFetch} --pr 123`,
		`${reply} --help`,
	]) {
		test(`does not automatically allow ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("only prompts for the reply stage of a compound command", async () => {
		const { result, selectCalls } = await invoke(
			`${quotedFetch} --pr 123 && ${reply} --resolve PRRT_example`,
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /reply-to-feedback\.sh/);
	});

	test("preserves explicit deny precedence for the bundled script", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: [`Bash(${quotedFetch} *)`] });
		const { result, selectCalls } = await invoke(
			`${quotedFetch} --pr 123`,
			cwd,
		);
		assert.deepEqual(result, {
			block: true,
			reason: `Bash command matches deny rule "Bash(${quotedFetch} *)"`,
		});
		assert.deepEqual(selectCalls, []);
	});
});

describe("gh kit repository file permissions", () => {
	const view = "gh kit repo file view";
	const readRunnerFile = `${view} images/macos/xcode-27-arm64-Readme.md -R actions/runner-images`;

	for (const command of [
		readRunnerFile,
		`${view} 'docs/Getting Started.md' --repo='owner/repo' --ref main --ref=v1`,
		"gh kit repo --help",
		"gh kit repo file --help",
		`${view} --help`,
	]) {
		test(`allows without project rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	test("allows the reported command to redirect output to /tmp with a broad rule", async () => {
		const outputDirectory = createEmptyProject("/tmp");
		const { result, selectCalls } = await invoke(
			`${readRunnerFile} > ${outputDirectory}/runner.md`,
			createProject(["gh kit *"]),
		);
		assert.equal(result, undefined);
		assert.deepEqual(selectCalls, []);
	});

	for (const command of [
		`${view} README.md --output=result.md`,
		`${view} README.md '--unknown'`,
		`${view} README.md --ref`,
		`${view} README.md --ref=@options.txt`,
		`${view} @options.txt`,
		`${view} README.md other.md`,
		`${view} docs/*.md`,
		`${view} $FILE`,
		`${readRunnerFile} > .git/config`,
		"gh kit repo file download README.md",
	]) {
		for (const rules of [[], ["gh kit *", "gh kit repo file view *"]]) {
			test(`requires approval (${rules.length ? "broad rules" : "defaults"}): ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(rules),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only prompts for the unsafe stage of a compound", async () => {
		const { result, selectCalls } = await invoke(
			`${readRunnerFile} && gh kit workflows cancel-all --pr 123`,
			createProject(["gh kit *"]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /gh kit workflows cancel-all/);
	});

	test("explicit denies override repository file defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(gh kit repo file view *)"] });
		const { result, selectCalls } = await invoke(readRunnerFile, cwd);
		assert.equal((result as { block: boolean }).block, true);
		assert.deepEqual(selectCalls, []);
	});
});

describe("apple-docs read-only permissions", () => {
	for (const command of [
		"apple-docs support view --path help/app-store-connect/reference/in-app-purchases-and-subscriptions/in-app-purchase-information --agent",
		"apple-docs support view '--path=help/app-store-connect/configure-in-app-purchase-settings/turn-on-family-sharing-for-in-app-purchases' --agent --json",
		"apple-docs support view --path support/fee-waiver --path=xcode/system-requirements --agent --agent",
		"apple-docs --verbose support view --path support/fee-waiver --non-interactive",
		"apple-docs support articles list --category membership --agent",
		"apple-docs support guides list --json",
		"apple-docs support guides contents --name=app-store-connect --agent",
		"apple-docs support glossary list --query 'in-app purchase' --agent",
		"apple-docs support glossary view --term 'Family Sharing' --agent",
		"apple-docs support terms list --category guidelines --agent",
		"apple-docs support terms view --name apple-developer-program-license-agreement --agent",
		"apple-docs support --help",
		"apple-docs support view -h",
		"apple-docs support guides contents --help",
		"apple-docs support guides list --agent | head -20",
	]) {
		test(`allows without project rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"apple-docs support view --path support/fee-waiver --output result.md",
		"apple-docs support view --path support/fee-waiver --output=result.md",
		"apple-docs support view --path support/fee-waiver --agent --unknown",
		"apple-docs support view --path support/fee-waiver --path --output=result.md",
		"apple-docs support view --path support/fee-waiver @options.txt",
		"apple-docs support view --path $DOC_PATH --agent",
		"apple-docs support view --path support/* --agent",
		"apple-docs support view --path $(cat path.txt) --agent",
		"apple-docs support download --path support/fee-waiver",
		"apple-docs support terms accept --name agreement",
		"apple-docs types view URLSession --technology Foundation --output=result.md",
		"apple-docs types search URLSession --technology Foundation --unknown",
		"apple-docs technologies list --output=result.json",
		"apple-docs agent skills get apple-docs --dir .agents",
	]) {
		for (const rules of [[], ["apple-docs *", "apple-docs support view *"]]) {
			test(`requires approval (${rules.length ? "broad rules" : "defaults"}): ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(rules),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	test("only prompts for the unsafe stage of a compound", async () => {
		const { result, selectCalls } = await invoke(
			"apple-docs support guides list --agent && apple-docs cache clean",
			createProject(["apple-docs *"]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /apple-docs cache clean/);
	});

	test("explicit denies override support defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(apple-docs support view *)"] });
		const { result, selectCalls } = await invoke(
			"apple-docs support view --path support/fee-waiver --agent",
			cwd,
		);
		assert.equal((result as { block: boolean }).block, true);
		assert.deepEqual(selectCalls, []);
	});
});

test("auto-allows Sentry docs without a project rule", async () => {
	const projectDirectory = createProject([]);

	for (const command of ["sentry docs search tracing", "sentry docs --help"]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("auto-allows simulator listing without a project rule", async () => {
	const projectDirectory = createProject([]);

	for (const command of [
		"xcrun simctl list devices",
		"xcrun simctl list --json",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("auto-allows read-only simulator subcommands without a project rule", async () => {
	const projectDirectory = createProject([]);
	const commands = [
		"xcrun simctl appinfo booted com.example.app",
		"xcrun simctl get_app_container device-id com.example.app data",
		"xcrun simctl getenv booted HOME",
		"xcrun simctl help",
		"xcrun simctl help erase",
		"xcrun simctl listapps booted",
		"xcrun simctl pbpaste booted",
		"xcrun simctl pbpaste -v device-id",
		"xcrun simctl io device-id enumerate",
		"xcrun simctl io booted enumerate --poll",
		"xcrun simctl io booted poll",
		"xcrun simctl location device-id list",
		"xcrun simctl runtime list",
		"xcrun simctl runtime list -v --json",
		"xcrun simctl runtime match list -j",
		"xcrun simctl ui device-id appearance",
		"xcrun simctl ui booted increase_contrast",
		"xcrun simctl ui booted content_size",
	];

	for (const command of commands) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("keeps mutating and file-writing simulator commands behind approval", async () => {
	const projectDirectory = createProject([]);
	const commands = [
		"xcrun simctl boot device-id",
		"xcrun simctl erase all",
		"xcrun simctl spawn booted rm -rf /tmp/data",
		"xcrun simctl diagnose --output /tmp/diagnostics",
		"xcrun simctl io booted screenshot enumerate",
		"xcrun simctl io booted recordVideo poll",
		"xcrun simctl io booted screenConfig power off",
		"xcrun simctl location booted set 0,0",
		"xcrun simctl runtime delete all",
		"xcrun simctl runtime match set sdk build",
		"xcrun simctl runtime list --json-output=/tmp/runtimes.json",
		"xcrun simctl runtime match list --json-output /tmp/runtimes.json",
		"xcrun simctl ui booted appearance dark",
		"xcrun simctl ui booted increase_contrast enabled",
		"xcrun simctl ui booted content_size increment",
		"xcrun simctl ui booted appearance dark appearance",
		"xcrun simctl listapps booted && xcrun simctl erase all",
	];

	for (const command of commands) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("auto-allows additional built-in low-risk commands", async () => {
	const projectDirectory = createProject([]);
	const commands = [
		"cmp before.txt after.txt",
		"sleep 1",
		"shasum archive.zip",
		"strings AppBinary",
		"nm AppBinary",
		"sentry --help",
		"sentry --version",
		"sentry help issue view",
		"sentry dashboard --help",
		"sentry cli defaults --help",
		"sentry auth status --json",
		"sentry auth whoami --json",
		"sentry cli defaults",
		"sentry cli fix --dry-run",
		"sentry cli import --dry-run",
		"sentry cli upgrade --check",
		"sentry dashboard list org/",
		"sentry dashboard view org/project/dashboard",
		"sentry dashboard revisions org/dashboard",
		"sentry org list",
		"sentry org view org",
		"sentry project list org/",
		"sentry project view org/project",
		"sentry replay list org/project",
		"sentry replay view replay-id",
		"sentry release list org/project",
		"sentry release view org/version",
		"sentry release deploys org/version",
		"sentry release propose-version --json",
		"sentry repo list org",
		"sentry team list org",
		"sentry issue list org/project",
		"sentry issue events PROJECT-1",
		"sentry issue view PROJECT-1",
		"sentry event list PROJECT-1",
		"sentry event view event-id",
		"sentry explore --json",
		"sentry log list org/project",
		"sentry log view log-id",
		"sentry span list org/project",
		"sentry span view span-id",
		"sentry trace list org/project",
		"sentry trace view 0123456789abcdef0123456789abcdef",
		"sentry trace logs 0123456789abcdef0123456789abcdef",
		"sentry trial list org",
		"sentry schema issues list",
		"git check-ignore build/output.js",
		"bundle info rake",
		"bundle show rake",
	];

	for (const command of commands) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("auto-allows help for built-in GitHub and Sentry commands", async () => {
	const projectDirectory = createProject([]);
	for (const command of [
		"gh --help",
		"gh help api",
		"gh api --help",
		"gh api repos/{owner}/{repo}/issues --help",
		"gh project item-list --help",
		"sentry --help",
		"sentry api --help",
		"sentry api issues/123/ --help",
		"sentry alert issues list --help",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

test("auto-allows documented GitHub inspection commands", async () => {
	const projectDirectory = createProject([]);
	for (const command of [
		"gh gist list",
		"gh gist view gist-id",
		"gh org list",
		"gh project field-list 1 --owner org",
		"gh project item-list 1 --owner org",
		"gh project view 1 --owner org",
		"gh workflow list",
		"gh workflow view build.yml",
		"gh ruleset check main",
		"gh cache list",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

describe("GitHub run watch permissions", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"gh run watch",
		"gh run watch 123",
		"gh run watch 123 --exit-status --interval 5 --compact -R owner/repo",
	]) {
		test(`automatically allows without a project rule: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	test("still prompts for a mutating stage after watching a run", async () => {
		const { result, selectCalls } = await invoke(
			"gh run watch 123 --exit-status && gh run rerun 123",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /gh run rerun 123/);
	});

	test("explicit deny rules override automatic run watch approval", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(gh run watch:*)"] });
		const { result, selectCalls } = await invoke("gh run watch 123", cwd);
		assert.deepEqual(result, {
			block: true,
			reason: 'Bash command matches deny rule "Bash(gh run watch:*)"',
		});
		assert.deepEqual(selectCalls, []);
	});
});

test("auto-allows documented Sentry inspection commands", async () => {
	const projectDirectory = createProject([]);
	for (const command of [
		"sentry alert issues list org/project",
		"sentry alert metrics view org/project/123",
		"sentry agent-conversation view org/conversation-id",
		"sentry debug-files check App.dSYM",
		"sentry feedback list org/project",
		"sentry monitor list org/project",
		"sentry platform list",
		"sentry sourcemap resolve ./dist",
		"sentry status show",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.equal(result, undefined, command);
		assert.deepEqual(selectCalls, [], command);
	}
});

describe("additional safe Sentry defaults", () => {
	beforeEach(() => {
		vi.stubEnv("HOME", createEmptyProject());
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	for (const command of [
		"sentry -h",
		"sentry -v",
		"sentry info",
		"sentry info --no-defaults --json --fields url,auth",
		"sentry info --config-status-json",
		"sentry dsn list",
		"sentry dsn list org/project --limit 10 --fresh --cursor next --json --fields name,dsn",
		"sentry dsn ls org/ -n 5 -f -c next",
		"sentry proguard uuid mapping.txt",
		"sentry proguard uuid 'build files/mapping.txt' --json --fields uuid",
		"sentry cli completion",
		"sentry cli completion bash",
		"sentry cli completion zsh --json",
		"sentry cli completion fish --fields script",
		"sentry status",
		"sentry status --json --fields status",
		"sentry status show --url https://status.sentry.io --json",
		"sentry dsn list --help",
		"sentry proguard uuid -h",
		"sentry cli completion --help",
		"sentry info --help",
		"sentry status --help",
		"sentry dsn list --json | jq '.[].name'",
	]) {
		test(`automatically allows without project rules: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.equal(result, undefined);
			assert.deepEqual(selectCalls, []);
		});
	}

	for (const command of [
		"sentry info --show-token",
		"sentry info --unknown",
		"sentry info --fields",
		"sentry info arbitrary-operand",
		"sentry dsn list --output keys.json",
		"sentry dsn ls --unknown",
		"sentry dsn list --cursor",
		"sentry dsn list *",
		"sentry dsn list $SENTRY_FLAGS",
		"sentry proguard uuid mapping.txt --output result.txt",
		"sentry proguard uuid mapping.txt --unknown",
		"sentry proguard uuid --fields",
		"sentry cli completion bash --install",
		"sentry cli completion custom-shell",
		"sentry cli completion bash --unknown",
		"sentry cli completion bash > .shellrc",
		"sentry status --unknown",
		"sentry status show --output status.json",
		"sentry status --url",
		"sentry status arbitrary-subcommand",
	]) {
		for (const broadRule of [false, true]) {
			test(`requires approval${broadRule ? " despite broad rules" : ""}: ${command}`, async () => {
				const { result, selectCalls } = await invoke(
					command,
					createProject(broadRule ? ["sentry:*"] : []),
				);
				assert.deepEqual(result, { block: true, reason: "Blocked by user" });
				assert.equal(selectCalls.length, 1);
			});
		}
	}

	for (const command of [
		"sentry proguard upload mapping.txt",
		"sentry replay download replay-id",
		"sentry snapshots diff baseline current",
		"sentry issue explain PROJECT-1",
		"sentry issue plan PROJECT-1",
		"sentry cli setup",
	]) {
		test(`keeps writes and remote analysis behind approval: ${command}`, async () => {
			const { result, selectCalls } = await invoke(command, createProject([]));
			assert.deepEqual(result, { block: true, reason: "Blocked by user" });
			assert.equal(selectCalls.length, 1);
		});
	}

	test("only skips safe Sentry stages in compound commands", async () => {
		const { result, selectCalls } = await invoke(
			"sentry info && sentry proguard uuid mapping.txt && sentry proguard upload mapping.txt",
			createProject([]),
		);
		assert.deepEqual(result, { block: true, reason: "Blocked by user" });
		assert.equal(selectCalls.length, 1);
		assert.match(selectCalls[0].message, /sentry proguard upload mapping.txt/);
	});

	test("explicit denies override additional Sentry defaults", async () => {
		const cwd = createProject([]);
		writePiPermissions(cwd, { deny: ["Bash(sentry:*)"] });
		for (const command of [
			"sentry info",
			"sentry dsn list",
			"sentry proguard uuid mapping.txt",
			"sentry cli completion zsh",
			"sentry status",
		]) {
			const { result, selectCalls } = await invoke(command, cwd);
			assert.deepEqual(result, {
				block: true,
				reason: 'Bash command matches deny rule "Bash(sentry:*)"',
			});
			assert.deepEqual(selectCalls, []);
		}
	});
});

test("keeps sensitive and mutating Sentry commands behind approval", async () => {
	const projectDirectory = createProject([]);
	const commands = [
		"sentry api projects/ -X DELETE",
		"sentry auth token",
		"sentry auth status --show-token",
		"sentry issue resolve PROJECT-1",
		"sentry issue explain PROJECT-1 --force",
		"sentry monitor run nightly -- echo ready",
		"sentry project delete org/project",
	];

	for (const command of commands) {
		const { result, selectCalls } = await invoke(command, projectDirectory);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
	}
});

test("auto-allows a pipeline of built-in safe commands without any project allow rule", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"grep -R token Sources | head -20",
		projectDirectory,
	);

	assert.equal(result, undefined);
	assert.deepEqual(selectCalls, []);
});

test("still prompts for a command that is neither built-in nor allowlisted", async () => {
	const projectDirectory = createProject([]);
	const { result, selectCalls } = await invoke(
		"unfamiliar-tool --do-something",
		projectDirectory,
	);

	assert.deepEqual(result, { block: true, reason: "Blocked by user" });
	assert.equal(selectCalls.length, 1);
});

test("reads a global permission file only once per rule kind", async () => {
	const temporaryHome = createEmptyProject();
	const projectDirectory = path.join(temporaryHome, "project");
	fs.mkdirSync(projectDirectory);
	const previousHome = process.env.HOME;
	process.env.HOME = temporaryHome;
	const globalPermissionsDirectory = path.join(temporaryHome, ".pi", "agent");
	fs.mkdirSync(globalPermissionsDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(globalPermissionsDirectory, "permissions.json"),
		"invalid JSON",
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

	try {
		await invoke("unfamiliar-tool --do-something", projectDirectory);
		assert.equal(warn.mock.calls.length, 2);
	} finally {
		warn.mockRestore();
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("describes all configured permission sources when no UI is available", async () => {
	const projectDirectory = createProject([]);
	const handler = createHandler();

	const result = await handler(
		{ toolName: "bash", input: { command: "unfamiliar-tool --do-something" } },
		{ cwd: projectDirectory, hasUI: false },
	);

	assert.deepEqual(result, {
		block: true,
		reason:
			"Bash command is not allowed by configured permissions and no UI is available.",
	});
});

test("prompts for an unallowlisted command after shell control operators", async () => {
	const projectDirectory = createProject(["git add *"]);

	for (const command of [
		"git add first-file && git commit -m commit",
		"git add first-file; git commit -m commit",
		"git add first-file | git commit -m commit",
	]) {
		const { result, selectCalls } = await invoke(command, projectDirectory, [
			"No",
		]);
		assert.deepEqual(
			result,
			{ block: true, reason: "Blocked by user" },
			command,
		);
		assert.equal(selectCalls.length, 1, command);
		assert.match(selectCalls[0].message, /git commit -m commit/, command);
		assert.equal(selectCalls[0].options.length, 4, command);
	}
});
