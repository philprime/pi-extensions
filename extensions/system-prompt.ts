import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function systemPromptExtension(pi: ExtensionAPI) {
	const sharedPrompt = readFileSync(
		new URL("../SYSTEM.md", import.meta.url),
		"utf8",
	).trim();

	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		systemPromptOptions.sections.shared_instructions = sharedPrompt;
	});
}
