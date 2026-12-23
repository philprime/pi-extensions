import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OTHER = "Other (type an answer)";
const CANCEL = "Cancel";

type Answer =
	| { status: "answered"; answer: string }
	| { status: "cancelled" | "unavailable" };

function result(structuredContent: Answer, text: string) {
	return {
		content: [{ type: "text" as const, text }],
		details: {},
		structuredContent,
	};
}

export default function askUserExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user one decision question with a short list of choices. The user can also type a different answer or cancel.",
		promptGuidelines: [
			"Use ask_user only when a user decision is necessary. It is not a permission or approval tool. If the picker is unavailable, ask the question in chat. Cancellation does not select a default.",
		],
		exposure: "model-only",
		executionMode: "sequential",
		parameters: Type.Object({
			question: Type.String({ pattern: "\\S", maxLength: 300 }),
			choices: Type.Array(Type.String({ pattern: "\\S", maxLength: 120 }), {
				minItems: 2,
				maxItems: 4,
				description:
					"Two to four distinct choices. The picker adds Other and Cancel.",
			}),
		}),
		outputSchema: Type.Object({
			status: Type.Unsafe<Answer["status"]>({
				type: "string",
				enum: ["answered", "cancelled", "unavailable"],
			}),
			answer: Type.Optional(Type.String()),
		}),
		async execute(_id, { question, choices }, signal, _onUpdate, ctx) {
			if (!ctx.hasUI)
				return result(
					{ status: "unavailable" },
					"No interactive picker is available. Ask the question in chat.",
				);
			const cancelled = () =>
				result(
					{ status: "cancelled" },
					"The question was cancelled. No answer was selected.",
				);
			if (signal?.aborted) return cancelled();
			const labels = choices.map((choice) => choice.trim());
			const options = [...labels, OTHER, CANCEL];
			if (new Set(options).size !== options.length)
				throw new Error(
					"Choose distinct labels and omit the built-in Other and Cancel choices.",
				);
			const selected = await ctx.ui.select(question, options, { signal });
			if (signal?.aborted || selected === undefined || selected === CANCEL)
				return cancelled();
			const answer =
				selected === OTHER
					? await ctx.ui.input(question, undefined, { signal })
					: selected;
			if (signal?.aborted || !answer?.trim()) return cancelled();
			return result({ status: "answered", answer }, `User answered: ${answer}`);
		},
	});
}
