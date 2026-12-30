import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
	FixIncomplete,
	FixIncompleteSchema,
	FixOutcomeSchema,
	FixReplyDraftSchema,
	FixReplyThreadSchema,
	FixVerificationFailureSchema,
	runFix,
} from "./lib/fix.ts";
import { FindingSchema } from "./lib/review.ts";

const ENTRY = "fix-pr-handoff";
const FixRequest = Type.Object({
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
	replyThreads: Type.Optional(
		Type.Array(FixReplyThreadSchema, { maxItems: 50 }),
	),
	maxRequests: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })),
	timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
});
export const FixParameters = Type.Union([
	FixRequest,
	Type.Object(
		{ action: Type.Literal("status") },
		{ additionalProperties: false },
	),
]);
const FixReport = Type.Union([
	Type.Object({
		status: Type.Literal("completed"),
		reviewedHeadSha: Type.String(),
		headSha: Type.String(),
		outcomes: Type.Array(FixOutcomeSchema),
		verification: Type.Union([
			Type.Literal("passed"),
			Type.Literal("failed"),
			Type.Literal("not-run"),
		]),
		verificationFailure: Type.Optional(FixVerificationFailureSchema),
		worktreeChanged: Type.Boolean(),
		replyDrafts: Type.Optional(Type.Array(FixReplyDraftSchema)),
	}),
	FixIncompleteSchema,
]);

function report(fix: Static<typeof FixReport>) {
	return {
		content: [
			{
				type: "text" as const,
				text: `Local fix report (not a review or publication):\n${JSON.stringify(fix, null, 2)}`,
			},
		],
		details: {},
		structuredContent: fix,
		...(fix.status === "incomplete" ? { isError: true } : {}),
	};
}

export default function fixExtension(pi: ExtensionAPI): void {
	const active = new Set<AbortController>();
	let generation = 0;
	pi.on("session_shutdown", () => {
		generation++;
		for (const controller of active) controller.abort();
	});
	pi.registerTool({
		name: "fix_pr",
		label: "Scoped PR fixer",
		description:
			"Repair authorized findings on the current HEAD using the normal gated file tools and an exact verification command. Provide review thread IDs to receive local reply drafts. Use status to recover the last report in this session. Does not commit, push, publish feedback, or independently review.",
		promptGuidelines: [
			"Use only after an explicit request to implement fixes. Gather current PR feedback and CI evidence first, and check status after an interruption before retrying. Verification is subject to the same execution policy as other Bash calls. Reply drafts are not published and need an accurate revision reference after committing.",
		],
		executionMode: "sequential",
		parameters: FixParameters,
		outputSchema: Type.Union([
			FixReport,
			Type.Object({ status: Type.Literal("failed"), error: Type.String() }),
		]),
		async execute(_id, input, parentSignal, _update, ctx) {
			if ("action" in input) {
				const last = ctx.sessionManager
					.getBranch()
					.slice()
					.reverse()
					.find(
						(entry) => entry.type === "custom" && entry.customType === ENTRY,
					);
				const data = last?.type === "custom" ? last.data : undefined;
				if (Value.Check(FixReport, data)) return report(data);
				const error = "No fix handoff has been recorded in this session.";
				return {
					content: [{ type: "text", text: error }],
					details: {},
					structuredContent: { status: "failed", error },
					isError: true,
				};
			}
			const controller = new AbortController();
			const session = generation;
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
				if (session === generation) pi.appendEntry(ENTRY, fix);
				return { ...report(fix), usage };
			} catch (error) {
				if (error instanceof FixIncomplete) {
					if (session === generation) pi.appendEntry(ENTRY, error.report);
					return report(error.report);
				}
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
