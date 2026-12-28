import { createHash, randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { FixOutcomeSchema, withFixLock } from "./lib/fix.ts";
import { FindingSchema, resolveRevision, reviewGit } from "./lib/review.ts";

const ENTRY = "pr-cycle";
const statuses = [
	"running",
	"awaiting_revision",
	"ready_for_human",
	"blocked",
	"limit_reached",
	"cancelled",
] as const;
const StateSchema = Type.Object({
	id: Type.String(),
	status: Type.Unsafe<(typeof statuses)[number]>({
		type: "string",
		enum: [...statuses],
	}),
	base: Type.String(),
	headSha: Type.String(),
	request: Type.String({ maxLength: 16_000 }),
	verifyCommand: Type.String({ maxLength: 4000 }),
	rounds: Type.Integer({ minimum: 0, maximum: 5 }),
	maxRounds: Type.Integer({ minimum: 1, maximum: 5 }),
	reservedRequests: Type.Integer({ minimum: 0, maximum: 120 }),
	maxRequests: Type.Integer({ minimum: 1, maximum: 120 }),
	deadline: Type.Number({ minimum: 0 }),
	fingerprints: Type.Array(Type.String()),
	reason: Type.Optional(Type.String()),
});
type Cycle = Static<typeof StateSchema>;
const ReviewSchema = Type.Object({
	status: Type.Literal("completed"),
	baseSha: Type.String(),
	headSha: Type.String(),
	findings: Type.Array(FindingSchema),
});
const FixSchema = Type.Object({
	status: Type.Literal("completed"),
	reviewedHeadSha: Type.String(),
	headSha: Type.String(),
	outcomes: Type.Array(FixOutcomeSchema),
	verification: Type.Unsafe<"passed" | "failed" | "not-run">({
		type: "string",
		enum: ["passed", "failed", "not-run"],
	}),
	worktreeChanged: Type.Boolean(),
});
function cycles(ctx: ExtensionToolContext): Map<string, Cycle> {
	const records = new Map<string, Cycle>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const data = entry.data as { version?: unknown; state?: unknown };
		if (data?.version !== 1 || !Value.Check(StateSchema, data.state))
			throw new Error(
				"Invalid saved controller state. Inspect it before starting new work.",
			);
		records.set(data.state.id, structuredClone(data.state));
	}
	return records;
}
function visible(state: Cycle) {
	return {
		id: state.id,
		status: state.status,
		headSha: state.headSha,
		rounds: state.rounds,
		reservedRequests: state.reservedRequests,
		...(state.reason ? { reason: state.reason } : {}),
	};
}
function report(state: Cycle) {
	const data = visible(state);
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
		details: {},
		structuredContent: data,
	};
}

export default function cycleExtension(pi: ExtensionAPI): void {
	let generation = 0;
	const active = new Map<string, AbortController>();
	pi.on("session_shutdown", () => {
		generation += 1;
		for (const controller of active.values()) controller.abort();
	});
	pi.registerTool({
		name: "pr_cycle",
		label: "Bounded review/fix controller",
		description:
			"Start, explicitly advance, or inspect a local revision-pinned review/fix cycle. Persists conservative request allowances, round limits, and deadline across advances. Local changes stop awaiting a separately authorized commit. No automatic commits, pushes, watching, or merge.",
		promptGuidelines: [
			"Use only for an explicitly requested review/fix cycle. Do not start a fresh cycle to bypass an exhausted budget or human blocker. Advance only after the user authorizes continuing on a new committed revision. Request allowances bound provider calls, not exact dollar cost.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			action: Type.Unsafe<"start" | "advance" | "status">({
				type: "string",
				enum: ["start", "advance", "status"],
			}),
			id: Type.Optional(Type.String()),
			base: Type.Optional(Type.String()),
			request: Type.Optional(Type.String({ maxLength: 16_000 })),
			verifyCommand: Type.Optional(Type.String({ maxLength: 4000 })),
			maxRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
			maxRequests: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
			timeoutSeconds: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 3600 }),
			),
		}),
		async execute(_id, input, parentSignal, _update, ctx) {
			const currentGeneration = generation;
			let state: Cycle | undefined;
			let controller: AbortController | undefined;
			const save = () => {
				if (state && generation === currentGeneration)
					pi.appendEntry(ENTRY, { version: 1, state: structuredClone(state) });
			};
			try {
				parentSignal?.throwIfAborted();
				const saved = cycles(ctx);
				if (input.action === "status") {
					if (!input.id) {
						const data = { cycles: [...saved.values()].map(visible) };
						return {
							content: [{ type: "text", text: JSON.stringify(data) }],
							details: {},
							structuredContent: data,
						};
					}
					const found = saved.get(input.id);
					if (!found) throw new Error("Unknown controller ID.");
					if (found.status === "running" && !active.has(found.id))
						return report({
							...found,
							status: "blocked",
							reason:
								"Interrupted run. Inspect the checkout before authorizing a new cycle.",
						});
					return report(found);
				}
				if (input.action === "start") {
					if (
						!input.base ||
						!input.request?.trim() ||
						!input.verifyCommand?.trim()
					)
						throw new Error(
							"Start requires base, original request, and an authorized verification command.",
						);
					state = {
						id: randomUUID(),
						status: "running",
						base: await resolveRevision(ctx.cwd, input.base, parentSignal),
						headSha: "",
						request: input.request,
						verifyCommand: input.verifyCommand,
						rounds: 0,
						maxRounds: input.maxRounds ?? 3,
						reservedRequests: 0,
						maxRequests: input.maxRequests ?? 60,
						deadline: Date.now() + (input.timeoutSeconds ?? 600) * 1000,
						fingerprints: [],
					};
					Value.Assert(StateSchema, state);
					save();
				} else {
					if (!input.id || !saved.has(input.id))
						throw new Error("Advance requires an existing controller ID.");
					state = saved.get(input.id);
					if (!state) throw new Error("Unknown controller ID.");
					if (state.status !== "awaiting_revision")
						return report({
							...state,
							...(state.status === "running"
								? {
										status: "blocked" as const,
										reason:
											"Interrupted run. Inspect the checkout before authorizing a new cycle.",
									}
								: {}),
						});
				}
				if (
					Date.now() >= state.deadline ||
					state.rounds >= state.maxRounds ||
					state.reservedRequests >= state.maxRequests
				) {
					state.status = "limit_reached";
					state.reason = "Round, deadline, or request allowance exhausted.";
					save();
					return report(state);
				}
				controller = new AbortController();
				active.set(state.id, controller);
				const signal = AbortSignal.any([
					controller.signal,
					AbortSignal.timeout(Math.max(1, state.deadline - Date.now())),
					...(parentSignal ? [parentSignal] : []),
				]);
				const head = await resolveRevision(ctx.cwd, "HEAD", signal);
				if (input.action === "advance" && head === state.headSha) {
					state.reason =
						"HEAD unchanged. Preserve local changes and obtain a separately authorized commit before advancing.";
					save();
					return report(state);
				}
				if (
					(await reviewGit(ctx.cwd, ["status", "--porcelain"], signal)).trim()
				)
					throw new Error(
						"Checkout is dirty. Preserve existing work before starting or advancing.",
					);
				state.headSha = head;
				state.rounds += 1;
				state.status = "running";
				delete state.reason;
				const reserve = () => {
					if (!state) throw new Error("Missing controller state.");
					const allowance = Math.min(
						12,
						state.maxRequests - state.reservedRequests,
					);
					state.reservedRequests += allowance;
					save();
					return allowance;
				};
				const reviewed = await ctx.executeTool(
					"review_pr",
					{
						base: state.base,
						head,
						request: state.request,
						maxRequests: reserve(),
					},
					{ signal },
				);
				if (reviewed.isError || reviewed.result.isError)
					throw new Error(
						"Independent review failed. Inspect its result before continuing.",
					);
				Value.Assert(ReviewSchema, reviewed.result.structuredContent);
				const review = reviewed.result.structuredContent;
				if (
					review.headSha !== head ||
					review.baseSha !== state.base ||
					(await resolveRevision(ctx.cwd, "HEAD", signal)) !== head
				)
					throw new Error("Stale review result or HEAD changed during review.");
				if (!review.findings.length) {
					await withFixLock(ctx.cwd, async () => {
						if (
							(await resolveRevision(ctx.cwd, "HEAD", signal)) !== head ||
							(
								await reviewGit(ctx.cwd, ["status", "--porcelain"], signal)
							).trim()
						)
							throw new Error("Checkout changed before verification.");
						const checked = await ctx.executeTool(
							"bash",
							{ command: state?.verifyCommand },
							{ signal },
						);
						if (checked.isError || checked.result.isError)
							throw new Error("Verification failed or was denied.");
						if ((await resolveRevision(ctx.cwd, "HEAD", signal)) !== head)
							throw new Error("HEAD changed during verification.");
					});
					state.status = (
						await reviewGit(ctx.cwd, ["status", "--porcelain"], signal)
					).trim()
						? "awaiting_revision"
						: "ready_for_human";
					state.reason =
						state.status === "ready_for_human"
							? "No substantiated findings and verification passed for this revision. A human owns review and merge."
							: "Verification changed tracked files. A separately authorized commit and fresh review are required.";
				} else {
					const fingerprint = createHash("sha256")
						.update(
							JSON.stringify(
								review.findings
									.map((item) => [
										item.severity,
										item.path,
										item.problem.trim().toLowerCase().replace(/\s+/g, " "),
									])
									.sort(),
							),
						)
						.digest("hex");
					if (state.fingerprints.includes(fingerprint))
						throw new Error(
							"Repeated findings without demonstrated progress require human input.",
						);
					state.fingerprints.push(fingerprint);
					const allowance = reserve();
					if (!allowance) {
						state.status = "limit_reached";
						state.reason = "Request allowance exhausted before fixing.";
						save();
						return report(state);
					}
					const repaired = await ctx.executeTool(
						"fix_pr",
						{
							request: state.request,
							review,
							verifyCommand: state.verifyCommand,
							maxRequests: allowance,
						},
						{ signal },
					);
					if (repaired.isError || repaired.result.isError)
						throw new Error(
							"Fixer failed. Inspect local state and its report before continuing.",
						);
					Value.Assert(FixSchema, repaired.result.structuredContent);
					const fix = repaired.result.structuredContent;
					if (
						fix.reviewedHeadSha !== head ||
						fix.headSha !== head ||
						(await resolveRevision(ctx.cwd, "HEAD", signal)) !== head
					)
						throw new Error(
							"Stale fixer result or HEAD changed during repair.",
						);
					if (fix.verification !== "passed")
						throw new Error(
							"Fixer verification failed or was not run. Inspect local changes before continuing.",
						);
					if (fix.outcomes.some((item) => item.resolution !== "fixed"))
						throw new Error(
							"Declined or blocked findings require a human decision before continuing.",
						);
					state.status = fix.worktreeChanged ? "awaiting_revision" : "blocked";
					state.reason = fix.worktreeChanged
						? "Local fixes require a separately authorized commit and fresh review. Nothing was committed or published."
						: "No new revision was produced. Resolve declined or blocked findings with a human.";
				}
				signal.throwIfAborted();
				save();
				return report(state);
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Controller failed.";
				if (state) {
					state.status =
						Date.now() >= state.deadline
							? "limit_reached"
							: controller?.signal.aborted || parentSignal?.aborted
								? "cancelled"
								: "blocked";
					state.reason = message;
					save();
					return report(state);
				}
				return {
					content: [{ type: "text", text: message }],
					details: {},
					structuredContent: { status: "failed", error: message },
					isError: true,
				};
			} finally {
				if (state && controller && active.get(state.id) === controller)
					active.delete(state.id);
			}
		},
	});
}
