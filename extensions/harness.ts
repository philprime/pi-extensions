import { stripVTControlCharacters } from "node:util";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	SourceInfo,
} from "@earendil-works/pi-coding-agent";

const SECTIONS = [
	"summary",
	"tools",
	"skills",
	"instructions",
	"extensions",
	"prompt",
];
const USAGE =
	"Usage: /info [summary|tools|skills|instructions|extensions|prompt]";

function metadata(value: string): string {
	return stripVTControlCharacters(value)
		.replace(/\p{Cc}/gu, " ")
		.replace(/(?:https?|ssh|git):\/\/[^\s]+/gi, (address) => {
			try {
				const url = new URL(address);
				url.username = "";
				url.password = "";
				url.search = "";
				url.hash = "";
				return url.toString();
			} catch {
				return "[redacted URL]";
			}
		});
}

function source(info: SourceInfo): string {
	return `${metadata(info.path)} (${info.scope}, ${info.origin}, ${metadata(info.source)})`;
}

function size(text: string): string {
	return `${text.length} characters, ~${Math.ceil(text.length / 4)} tokens`;
}

function summary(pi: ExtensionAPI, ctx: ExtensionCommandContext): string[] {
	const settings = pi.getSettings();
	const model = ctx.model;
	const usage = ctx.getContextUsage();
	const options = ctx.getSystemPromptOptions();
	let context = "Context: unavailable";
	if (usage) {
		context = `Context runtime estimate: ${usage.tokens ?? "unknown"} / ${usage.contextWindow} tokens`;
		if (usage.percent !== null) context += ` (${usage.percent.toFixed(1)}%)`;
	}
	return [
		"Harness inspector",
		`Working directory: ${metadata(ctx.cwd)}`,
		model
			? `Active model: ${metadata(model.provider)}/${metadata(model.id)}`
			: "Active model: unavailable",
		`Thinking: ${pi.getThinkingLevel()}`,
		`Configured default model: ${metadata(settings.defaultProvider ?? "unset")}/${metadata(settings.defaultModel ?? "unset")}`,
		`Configured defaultTools: ${settings.defaultTools?.map(metadata).join(", ") ?? "Pi defaults"}`,
		"Settings are Pi's effective merged values; per-setting source is not exposed by the extension API.",
		`Tools: ${pi.getActiveTools().length} selected / ${pi.getAllTools().length} registered`,
		`Discovered skills: ${options.skills?.length ?? 0}`,
		`Loaded instruction files: ${options.contextFiles?.length ?? 0}`,
		context,
		`Effective system prompt: ${size(ctx.getSystemPrompt())}`,
		"Prompt sizes use characters / 4, not a model tokenizer. Context usage is Pi's runtime estimate.",
		"",
		USAGE,
		"Read-only local metadata. Raw prompts, descriptions, credentials, and full settings are not displayed.",
	];
}

function tools(pi: ExtensionAPI): string[] {
	const active = new Set(pi.getActiveTools());
	return [
		"Harness tools",
		...[...pi.getAllTools()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.flatMap((tool) => [
				`${metadata(tool.name)}: ${active.has(tool.name) ? "selected" : "not selected"}, exposure=${tool.exposure}`,
				`  ${source(tool.sourceInfo)}`,
			]),
		"Selection is Pi's active set; codemode may hide selected declarations. Non-selected codemode/deferred tools can remain callable. Exposure does not grant permission.",
	];
}

function skills(ctx: ExtensionCommandContext): string[] {
	const discovered = ctx.getSystemPromptOptions().skills ?? [];
	return [
		"Discovered harness skills (bodies are not loaded by inspection)",
		...(discovered.length
			? [...discovered]
					.sort((a, b) => a.name.localeCompare(b.name))
					.flatMap((skill) => [
						`${metadata(skill.name)}: ${skill.disableModelInvocation ? "explicit-only" : "model-discoverable"}`,
						`  ${source(skill.sourceInfo)}`,
					])
			: ["None"]),
	];
}

function instructions(ctx: ExtensionCommandContext): string[] {
	const files = ctx.getSystemPromptOptions().contextFiles ?? [];
	return [
		"Loaded project instruction files (base prompt inputs)",
		...(files.length
			? files.map((file) => `${metadata(file.path)}: ${size(file.content)}`)
			: ["None"]),
		"Only already loaded file metadata is shown. Inspection does not read or rediscover files.",
	];
}

function extensions(pi: ExtensionAPI): string[] {
	const contributions = [
		...pi.getAllTools().map((tool) => tool.sourceInfo),
		...pi
			.getCommands()
			.filter((command) => command.source === "extension")
			.map((command) => command.sourceInfo),
	];
	const sources = new Map<string, SourceInfo>();
	for (const info of contributions) {
		if (info.source === "builtin" || info.source === "sdk") continue;
		const key = JSON.stringify([
			info.path,
			info.source,
			info.scope,
			info.origin,
		]);
		sources.set(key, info);
	}
	return [
		"Contributing extensions (partial inventory)",
		...[...sources.values()].map(source).sort(),
		"Only extensions exposed through tool/command provenance are listed. Event-only extensions are not exposed by the public API.",
		"Source URL credentials, query strings, and fragments are omitted.",
	];
}

function prompt(ctx: ExtensionCommandContext): string[] {
	const sections = new Map<string, string>();
	const unsectioned: string[] = [];
	for (const message of ctx.sessionManager.buildSessionProjection().messages) {
		if (message.role !== "system") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => part.text).join("\n");
		if (text) unsectioned.push(text);
		for (const [name, content] of Object.entries(message.sections ?? {})) {
			if (content === null) sections.delete(name);
			else sections.set(name, content);
		}
	}
	const options = ctx.getSystemPromptOptions();
	return [
		"Harness prompt metadata",
		`Effective system prompt: ${size(ctx.getSystemPrompt())}`,
		"Last recorded prompt sections on the selected branch:",
		...(sections.size
			? [...sections].map(
					([name, content]) => `${metadata(name)}: ${size(content)}`,
				)
			: ["No recorded prompt sections yet."]),
		...(unsectioned.length
			? [
					`Opaque/unsectioned prompt content: ${size(unsectioned.join("\n\n"))}. Section attribution unavailable for this text.`,
				]
			: []),
		"",
		"Additional base prompt sections (not necessarily the last request):",
		...Object.entries(options.sections ?? {}).map(
			([name, content]) => `${metadata(name)}: ${size(content)}`,
		),
		`Appended base prompt: ${size(options.appendSystemPrompt ?? "")}`,
		"Sizes are estimates using characters / 4. Base inputs and recorded sections overlap and must not be added together. Tool schema tokens are not included.",
		"The public API does not identify which extension last changed each prompt section. No raw prompt content is displayed.",
	];
}

export default function harnessExtension(pi: ExtensionAPI): void {
	pi.registerCommand("info", {
		description:
			"Inspect live tools, skills, prompt metadata, and configuration without changing the session",
		getArgumentCompletions(prefix) {
			return SECTIONS.filter((section) => section.startsWith(prefix)).map(
				(section) => ({ value: section, label: section }),
			);
		},
		async handler(args, ctx) {
			if (!ctx.hasUI) return;
			const section = args.trim() || "summary";
			let lines: string[];
			switch (section) {
				case "summary":
					lines = summary(pi, ctx);
					break;
				case "tools":
					lines = tools(pi);
					break;
				case "skills":
					lines = skills(ctx);
					break;
				case "instructions":
					lines = instructions(ctx);
					break;
				case "extensions":
					lines = extensions(pi);
					break;
				case "prompt":
					lines = prompt(ctx);
					break;
				default:
					ctx.ui.notify(USAGE, "error");
					return;
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
