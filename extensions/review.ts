import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	FindingSchema,
	FollowUpSchema,
	PreviousReviewSchema,
	runReview,
} from "./lib/review.ts";

export default function reviewExtension(pi: ExtensionAPI): void {
	const active = new Set<AbortController>();
	pi.on("session_shutdown", () => {
		for (const controller of active) controller.abort();
	});
	pi.registerTool({
		name: "review_pr",
		label: "Independent revision review",
		description:
			"Review explicit local base/head commits against the original request in a fresh read-only child. Returns structured, revision-pinned findings or an explicit no-findings result. Does not edit, execute repository code, or publish feedback.",
		promptGuidelines: [
			"Use review_pr only for requested independent review. Resolve/fetch remote PR revisions in the parent using the GitHub workflow first. An empty findings array is not proof of verification or permission to merge.",
			"Be the driver's review counterpart: review, propose changes, and use the review-pr skill to publish one confirmed comment-only review. Do not edit the project in this role. Agreement with a finding or clarification of the desired behavior does not authorize implementation. Switch to a fixer only when the user explicitly requests implementation.",
			"For a revised head, include previous published threads when available. Report addressed and still-open threads separately from new findings, without reposting existing inline feedback. Report CI for the exact reviewed head separately.",
		],
		executionMode: "sequential",
		outputSchema: Type.Union([
			Type.Object({
				status: Type.Literal("completed"),
				baseSha: Type.String(),
				headSha: Type.String(),
				findings: Type.Array(FindingSchema),
				previousHeadSha: Type.Optional(Type.String()),
				followUp: Type.Optional(FollowUpSchema),
			}),
			Type.Object({ status: Type.Literal("failed"), error: Type.String() }),
		]),
		parameters: Type.Object({
			base: Type.String({ minLength: 1 }),
			head: Type.String({ minLength: 1 }),
			request: Type.String({ minLength: 1, maxLength: 16_000 }),
			previous: Type.Optional(PreviousReviewSchema),
			maxRequests: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 180 })),
		}),
		async execute(_id, input, parentSignal, _update, ctx) {
			const controller = new AbortController();
			active.add(controller);
			try {
				const timeout = input.timeoutSeconds ?? 120;
				if (!Number.isInteger(timeout) || timeout < 1 || timeout > 180)
					throw new Error("Review timeout must be between 1 and 180 seconds.");
				const signal = AbortSignal.any([
					controller.signal,
					AbortSignal.timeout(timeout * 1000),
					...(parentSignal ? [parentSignal] : []),
				]);
				const { review, usage } = await runReview(ctx, input, signal);
				return {
					content: [
						{
							type: "text",
							text:
								review.findings.length || review.followUp?.length
									? `Independent review: ${review.findings.length} findings.\n${JSON.stringify(review, null, 2)}`
									: `Independent review: no findings for ${review.headSha}. Verification was not run.`,
						},
					],
					details: {},
					structuredContent: review,
					usage,
				};
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Review failed.";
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
