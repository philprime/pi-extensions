import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ExtensionToolContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const rule = Type.Object(
	{
		prefix: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
		decision: Type.Union([
			Type.Literal("allow"),
			Type.Literal("prompt"),
			Type.Literal("forbidden"),
		]),
	},
	{ additionalProperties: false },
);
export type ExecutionRule = Static<typeof rule>;
const schema = Type.Object(
	{
		profile: Type.Optional(
			Type.Union([Type.Literal("workspace"), Type.Literal("read-only")]),
		),
		reviewer: Type.Optional(
			Type.Union([Type.Literal("user"), Type.Literal("jev")]),
		),
		rules: Type.Optional(Type.Array(rule)),
		httpsHosts: Type.Optional(
			Type.Array(Type.String({ pattern: "^[a-z0-9][a-z0-9.-]*$" })),
		),
		github: Type.Optional(
			Type.Object(
				{
					executable: Type.String({ pattern: "^/" }),
					repositories: Type.Array(
						Type.String({
							pattern:
								"^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$",
						}),
					),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);
export type ExecutionPolicy = Static<typeof schema>;

// Only personal configuration can grant capabilities. Never discover policy
// by walking up from an untrusted repository.
export function executionPolicy(): ExecutionPolicy {
	const file = path.join(getAgentDir(), "execution-policy.json");
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error("Cannot read personal execution policy.");
	}
	try {
		const policy: unknown = JSON.parse(raw);
		if (Value.Check(schema, policy)) return policy;
	} catch {}
	throw new Error(`Invalid execution policy: ${file}`);
}

export function allowedHttps(policy: ExecutionPolicy, input: unknown): string {
	if (typeof input === "string" && URL.canParse(input)) {
		const url = new URL(input);
		if (
			url.protocol === "https:" &&
			!url.port &&
			!url.username &&
			!url.password &&
			policy.httpsHosts?.includes(url.hostname)
		)
			return url.href;
	}
	throw new Error("HTTPS destination blocked by execution policy.");
}

// Jev may narrow an already trusted read. It never sees secrets, repository
// identifiers, command arguments, user messages or tool output.
export async function reviewRead(
	ctx: ExtensionToolContext,
	operation: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const model = ctx.modelRegistry.getModelOfType(
			"classifier",
			"typesafe",
			"jev-latest",
		);
		if (!model) return false;
		const timeout = AbortSignal.timeout(5000);
		const result = await ctx.modelRegistry.classify(
			model,
			{
				state: { operation },
				questions: {
					risk: {
						type: "choice",
						instructions:
							"Should this read from a trusted GitHub repository require human review?",
						criteria: {
							low: "Routine read of public metadata",
							review:
								"May disclose sensitive logs, code, or private content, or is uncertain",
						},
					},
				},
			},
			{ signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
		);
		const answer =
			result.stopReason === "stop" ? result.answers.risk : undefined;
		return (
			!signal?.aborted &&
			!timeout.aborted &&
			answer?.type === "choice" &&
			(answer.probabilities.low ?? 0) >= 0.98
		);
	} catch {
		return false;
	}
}
