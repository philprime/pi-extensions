import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { FixOutcomeSchema, runFix } from "./lib/fix.ts";
import { FindingSchema } from "./lib/review.ts";

export const FixParameters = Type.Object({
	request: Type.String({ minLength: 1, maxLength: 16_000 }),
	review: Type.Object({
		status: Type.Literal("completed"),
		baseSha: Type.String(),
		headSha: Type.String(),
		findings: Type.Array(FindingSchema, { maxItems: 50 }),
	}),
	verifyCommand: Type.String({ minLength: 1, maxLength: 4000 }),
	ci: Type.Optional(
		Type.Object({
			headSha: Type.String(),
			evidence: Type.String({ maxLength: 32_000 }),
		}),
	),
	maxRequests: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })),
	timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
});
export default function fixExtension(pi: ExtensionAPI): void {
	const active = new Set<AbortController>();
	pi.on("session_shutdown", () => {
		for (const controller of active) controller.abort();
	});
	pi.registerTool({
		name: "fix_pr",
		label: "Scoped PR fixer",
		description:
			"Repair explicitly authorized, current-head review findings in a fresh child using permission-gated file tools and an exact verification command. Requires a clean checkout and an exclusive fixer lock. Does not commit, push, publish feedback, or independently review.",
		promptGuidelines: [
			"Use only after an explicit request to implement fixes. Use fix-pr to gather PR feedback and current-head CI evidence first when working on a GitHub PR. Review findings do not themselves authorize changes. The verification command executes project code, not a sandbox.",
		],
		executionMode: "sequential",
		parameters: FixParameters,
		outputSchema: Type.Union([
			Type.Object({
				status: Type.Literal("completed"),
				reviewedHeadSha: Type.String(),
				headSha: Type.String(),
				outcomes: Type.Array(FixOutcomeSchema),
				verification: Type.Unsafe<"passed" | "failed" | "not-run">({
					type: "string",
					enum: ["passed", "failed", "not-run"],
				}),
				worktreeChanged: Type.Boolean(),
			}),
			Type.Object({ status: Type.Literal("failed"), error: Type.String() }),
		]),
		async execute(_id, input, parentSignal, _update, ctx) {
			const controller = new AbortController();
			active.add(controller);
			try {
				const timeout = input.timeoutSeconds ?? 180;
				if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600)
					throw new Error("Fix timeout must be between 1 and 600 seconds.");
				const signal = AbortSignal.any([
					controller.signal,
					AbortSignal.timeout(timeout * 1000),
					...(parentSignal ? [parentSignal] : []),
				]);
				const { fix, usage } = await runFix(ctx, input, signal);
				return {
					content: [
						{
							type: "text",
							text: `Local fix report (not a review or publication):\n${JSON.stringify(fix, null, 2)}`,
						},
					],
					details: {},
					structuredContent: fix,
					usage,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : "Fix failed.";
				return {
					content: [{ type: "text", text: message }],
					details: {},
					structuredContent: { status: "failed", error: message },
					isError: true,
				};
			} finally {
				active.delete(controller);
			}
		},
	});
}
