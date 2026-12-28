import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	discoverAndLoadExtensions,
	type ExtensionCommandContext,
	SessionManager,
	type Skill,
	type SlashCommandInfo,
	type SourceInfo,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type TestContext, test } from "vitest";

const builtin: SourceInfo = {
	path: "builtin:read",
	source: "builtin",
	scope: "temporary",
	origin: "top-level",
};
const extensionSource: SourceInfo = {
	path: "/extensions/example.ts",
	source:
		"git:https://user:source-secret@example.com/extensions?token=query-secret#fragment-secret",
	scope: "user",
	origin: "package",
};

function tool(
	name: string,
	exposure: ToolInfo["exposure"],
	sourceInfo = builtin,
): ToolInfo {
	return {
		name,
		description: "private tool description",
		parameters: Type.Object({}),
		exposure,
		sourceInfo,
	};
}

function skill(name: string, disableModelInvocation = false): Skill {
	return {
		name,
		description: "private skill description",
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: {
			path: `/skills/${name}/SKILL.md`,
			source: "local",
			scope: "project",
			origin: "top-level",
		},
		disableModelInvocation,
	};
}

async function createHarness(context: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "pi-harness-test-"));
	context.onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const loaded = await discoverAndLoadExtensions(
		[resolve(".")],
		directory,
		directory,
	);
	assert.deepEqual(loaded.errors, []);
	const command = loaded.extensions
		.flatMap((extension) => [...extension.commands.entries()])
		.find(([name]) => name === "info")?.[1];
	assert.ok(command, "the package must expose the /info inspector");
	const notifications: { message: string; type?: string }[] = [];
	const session = SessionManager.inMemory(directory);
	const state = {
		active: ["read", "example"],
		tools: [
			tool("read", "direct"),
			tool("grep", "direct"),
			tool("example", "codemode", extensionSource),
		],
		commands: [
			{ name: "example", source: "extension", sourceInfo: extensionSource },
			{
				name: "example-again",
				source: "extension",
				sourceInfo: extensionSource,
			},
		] as SlashCommandInfo[],
		settings: {
			defaultProvider: "configured-provider",
			defaultModel: "configured-model",
			defaultTools: ["+grep"],
		},
		options: {
			cwd: directory,
			contextFiles: [
				{ path: join(directory, "AGENTS.md"), content: "instruction-secret" },
			],
			skills: [skill("review"), skill("manual", true)],
			sections: { local: "section-secret" },
		},
		prompt: "x".repeat(400),
		usage: {
			tokens: 250_000,
			contextWindow: 500_000,
			percent: 50,
		} as ReturnType<ExtensionCommandContext["getContextUsage"]>,
	};
	Object.defineProperty(state.settings, "apiKey", {
		enumerable: true,
		get() {
			throw new Error("must not inspect credential settings");
		},
	});
	loaded.runtime.getActiveTools = () => [...state.active];
	loaded.runtime.getAllTools = () => state.tools;
	loaded.runtime.getCommands = () => [...state.commands];
	loaded.runtime.getSettings = () => state.settings;
	loaded.runtime.getThinkingLevel = () => "high";
	const ctx = {
		mode: "rpc",
		hasUI: true,
		cwd: directory,
		sessionManager: session,
		model: {
			id: "active-model",
			name: "Active model",
			provider: "active-provider",
			api: "openai-completions",
			baseUrl: "https://example.com?token=model-secret",
			headers: { Authorization: "Bearer header-secret" },
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500_000,
			maxTokens: 16_000,
		},
		getSystemPromptOptions: () => state.options,
		getSystemPrompt: () => state.prompt,
		getContextUsage: () => state.usage,
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
		},
	} as unknown as ExtensionCommandContext;
	return {
		state,
		ctx,
		session,
		notifications,
		async inspect(section = "") {
			await command.handler(section, ctx);
			return notifications.at(-1)?.message ?? "";
		},
	};
}

test("/info separates live state, configured defaults, and context estimates without changing the session", async (context) => {
	const harness = await createHarness(context);
	const report = await harness.inspect();
	assert.match(report, /active-provider\/active-model/);
	assert.match(report, /configured-provider\/configured-model/);
	assert.match(report, /high/);
	assert.match(report, /2 selected.*3 registered/);
	assert.match(report, /250[,_]?000.*500[,_]?000/);
	assert.match(report, /estimate/i);
	assert.match(report, /100.*tokens/i);
	assert.match(report, /source.*not exposed/i);
	assert.deepEqual(harness.state.active, ["read", "example"]);
	assert.equal(harness.session.getEntries().length, 0);
});

test("/info tools reads current selection and distinguishes exposure from availability", async (context) => {
	const harness = await createHarness(context);
	harness.state.active = ["read"];
	const report = await harness.inspect("tools");
	assert.match(report, /read.*selected.*direct/);
	assert.match(report, /grep.*not selected.*direct/);
	assert.match(report, /example.*not selected.*codemode/);
	assert.match(report, /callable/i);
	assert.match(report, /builtin:read/);
	assert.match(report, /user.*package/);
	assert.doesNotMatch(report, /private tool description/);
	harness.state.active.push("grep");
	assert.match(
		await harness.inspect("tools"),
		/^grep: selected, exposure=direct$/m,
	);
});

test("/info tools does not reorder the runtime's tool metadata", async (context) => {
	const harness = await createHarness(context);
	await harness.inspect("tools");
	assert.deepEqual(
		harness.state.tools.map((item) => item.name),
		["read", "grep", "example"],
	);
});

test("/info redacts case-insensitive URL schemes", async (context) => {
	const harness = await createHarness(context);
	harness.state.tools = [
		tool("remote", "codemode", {
			...extensionSource,
			source:
				"git:HTTPS://user:upper-secret@example.com/extensions?token=query-secret",
		}),
	];
	const report = await harness.inspect("tools");
	assert.match(report, /https:\/\/example\.com\/extensions/);
	assert.doesNotMatch(report, /upper-secret|query-secret/);
});

test("/info skills reports discovery provenance without loading skill bodies", async (context) => {
	const harness = await createHarness(context);
	const report = await harness.inspect("skills");
	assert.match(report, /review/);
	assert.match(report, /manual.*explicit.only/i);
	assert.match(report, /project.*top-level/);
	assert.match(report, /\/skills\/review\/SKILL\.md/);
	assert.doesNotMatch(report, /private skill description/);
});

test("/info instructions reports only already loaded file metadata", async (context) => {
	const harness = await createHarness(context);
	const report = await harness.inspect("instructions");
	assert.ok(report.includes(join(harness.ctx.cwd, "AGENTS.md")));
	assert.match(report, /18 characters/);
	assert.doesNotMatch(report, /instruction-secret/);
});

test("/info extensions deduplicates contributing extensions and redacts credential-bearing source URLs", async (context) => {
	const harness = await createHarness(context);
	const report = await harness.inspect("extensions");
	assert.equal(report.match(/\/extensions\/example\.ts/g)?.length, 1);
	assert.match(report, /https:\/\/example\.com\/extensions/);
	assert.match(report, /partial/i);
	assert.match(report, /event.only/i);
	assert.doesNotMatch(report, /source-secret|query-secret|fragment-secret/);
});

test("/info prompt follows section patches and the selected branch without exposing prompt content", async (context) => {
	const harness = await createHarness(context);
	const first = harness.session.appendMessage({
		role: "system",
		content: "",
		sections: { original: "aaaa" },
		timestamp: 1,
	});
	harness.session.appendMessage({
		role: "system",
		content: "",
		sections: { original: null, replacement: "bbbbbbbb" },
		timestamp: 2,
	});
	const report = await harness.inspect("prompt");
	assert.match(report, /last recorded/i);
	assert.match(report, /replacement.*8 characters.*2.*tokens/);
	assert.doesNotMatch(report, /original|bbbbbbbb|section-secret/);
	harness.session.branch(first);
	const earlier = await harness.inspect("prompt");
	assert.match(earlier, /original.*4 characters.*1.*tokens/);
	assert.doesNotMatch(earlier, /replacement/);
});

test("/info prompt identifies unavailable section attribution and opaque replacements", async (context) => {
	const harness = await createHarness(context);
	assert.match(await harness.inspect("prompt"), /no recorded.*sections/i);
	harness.session.appendMessage({
		role: "system",
		content: "opaque-secret",
		timestamp: 1,
	});
	const report = await harness.inspect("prompt");
	assert.match(report, /opaque/i);
	assert.doesNotMatch(report, /obsolete|opaque-secret/);
});

test("/info prompt preserves named sections when later system text is appended", async (context) => {
	const harness = await createHarness(context);
	harness.session.appendMessage({
		role: "system",
		content: "",
		sections: { retained: "aaaa" },
		timestamp: 1,
	});
	harness.session.appendMessage({
		role: "system",
		content: "opaque-secret",
		timestamp: 2,
	});
	const report = await harness.inspect("prompt");
	assert.match(report, /retained.*4 characters.*1.*tokens/);
	assert.match(report, /unsectioned.*13 characters/i);
	assert.doesNotMatch(report, /opaque-secret/);
});

test("/info prompt uses Pi's compaction-aware prompt checkpoint", async (context) => {
	const harness = await createHarness(context);
	harness.session.appendMessage({
		role: "system",
		content: "",
		sections: { retained: "aaaa", removed: "secret" },
		timestamp: 1,
	});
	harness.session.appendMessage({
		role: "system",
		content: "",
		sections: { removed: null },
		timestamp: 2,
	});
	harness.session.appendCompaction("Conversation summary", null, 100);
	const report = await harness.inspect("prompt");
	assert.match(report, /retained.*4 characters.*1.*tokens/);
	assert.doesNotMatch(report, /removed|secret|Conversation summary/);
});

test("/info removes terminal controls from displayed metadata", async (context) => {
	const harness = await createHarness(context);
	harness.state.tools.push(tool("unsafe\u001b[31m\nname", "direct"));
	const report = await harness.inspect("tools");
	assert.match(report, /unsafe name/);
	assert.equal(report.includes("\u001b"), false);
});

test("/info never dumps raw prompt, model headers, or settings", async (context) => {
	const harness = await createHarness(context);
	harness.state.prompt = "prompt-secret";
	for (const section of [
		"",
		"tools",
		"skills",
		"instructions",
		"extensions",
		"prompt",
	]) {
		assert.doesNotMatch(
			await harness.inspect(section),
			/prompt-secret|section-secret|instruction-secret|model-secret|header-secret|source-secret|query-secret|fragment-secret/,
		);
	}
});

test("/info reports unknown context instead of zero after compaction", async (context) => {
	const harness = await createHarness(context);
	harness.state.usage = { tokens: null, contextWindow: 500_000, percent: null };
	assert.match(await harness.inspect(), /unknown.*500[,_]?000/i);
	harness.state.usage = undefined;
	harness.ctx.model = undefined;
	const report = await harness.inspect();
	assert.match(report, /model.*unavailable/i);
	assert.match(report, /context.*unavailable/i);
});

test("/info rejects unknown sections without falling through to a report", async (context) => {
	const harness = await createHarness(context);
	const report = await harness.inspect("credentials");
	assert.match(report, /usage:.*info/i);
	assert.equal(harness.notifications.at(-1)?.type, "error");
});

test("/info avoids UI and inspection when no interactive host is available", async (context) => {
	const harness = await createHarness(context);
	harness.ctx.hasUI = false;
	harness.ctx.getSystemPromptOptions = () => {
		throw new Error("must not inspect without UI");
	};
	await harness.inspect();
	assert.deepEqual(harness.notifications, []);
});
