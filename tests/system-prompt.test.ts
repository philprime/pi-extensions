import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	type BeforeAgentStartEvent,
	discoverAndLoadExtensions,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import systemPromptExtension from "../extensions/system-prompt.ts";

const sharedPrompt = readFileSync(
	new URL("../SYSTEM.md", import.meta.url),
	"utf8",
).trim();

type PromptOptions = BeforeAgentStartEvent["systemPromptOptions"];

function startAgent(customPrompt?: string) {
	let handler: ((event: BeforeAgentStartEvent) => void) | undefined;
	systemPromptExtension({
		on(name: string, callback: typeof handler) {
			if (name === "before_agent_start") handler = callback;
		},
	} as ExtensionAPI);
	if (!handler) throw new Error("Missing before_agent_start handler");

	const systemPromptOptions: PromptOptions = {
		customPrompt,
		appendSystemPrompt: "Pi's existing addendum",
		sections: { other: "Another extension's instructions" },
		cwd: process.cwd(),
		selectedTools: ["read"],
		hiddenTools: [],
		toolSnippets: {},
		toolGuidelines: {},
		promptGuidelines: [],
		contextFiles: [],
		skills: [],
	};
	handler({
		type: "before_agent_start",
		messageType: "user",
		prompt: "Test prompt",
		images: undefined,
		systemPrompt: "Pi's assembled prompt",
		systemPromptOptions,
	});
	return systemPromptOptions;
}

test.each([undefined, "Machine-specific instructions"])(
	"adds the shared prompt without replacing Pi's prompt inputs (%s)",
	(customPrompt) => {
		const options = startAgent(customPrompt);
		expect(sharedPrompt).not.toBe("");
		expect(options.customPrompt).toBe(customPrompt);
		expect(options.appendSystemPrompt).toBe("Pi's existing addendum");
		expect(options.sections).toEqual({
			other: "Another extension's instructions",
			shared_instructions: sharedPrompt,
		});
	},
);

test("loads the shared prompt extension through Pi's package loader", async ({
	onTestFinished,
}) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-system-prompt-loader-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const loaded = await discoverAndLoadExtensions(
		[resolve(".")],
		directory,
		directory,
	);

	expect(loaded.errors).toEqual([]);
	const extension = loaded.extensions.find(
		(entry) => basename(entry.resolvedPath) === "system-prompt.ts",
	);
	expect(extension?.handlers.has("before_agent_start")).toBe(true);
});
