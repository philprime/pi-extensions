import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	literalSimpleCommandWords,
	prefixDecision,
} from "../bash-permission-parser.ts";
import { checkoutIdentity, githubOrigin } from "../project-sandbox.ts";
import {
	type ExecutionPolicy,
	executionPolicy,
	reviewRead,
} from "./execution-policy.ts";

// Resolve only absolute PATH entries. The prompt and spawn use the same executable,
// not a shell lookup that could select a different binary after consent.
function hostTarget(cwd: string, name: string) {
	const identity = checkoutIdentity(cwd);
	for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!path.isAbsolute(directory)) continue;
		const file = path.join(directory, name);
		try {
			fs.accessSync(file, fs.constants.X_OK);
		} catch {
			continue;
		}
		const executable = fs.realpathSync(file);
		const stat = fs.statSync(executable, { bigint: true });
		if (!stat.isFile()) continue;
		return {
			identity,
			executable,
			device: stat.dev,
			inode: stat.ino,
			modified: stat.ctimeNs,
		};
	}
	throw new Error("Host executable not found on PATH.");
}

const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;
const positiveId = /^[1-9][0-9]*$/;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const reference = "@created-pr";

type Step = {
	command: string;
	name: string;
	args: string[];
	target: ReturnType<typeof hostTarget>;
	createdIn?: string;
};

function parseStep(command: string, cwd: string, previous?: Step): Step {
	const [name, ...args] = literalSimpleCommandWords(command) ?? [];
	if (
		!name ||
		!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name) ||
		controls.test(command) ||
		command.length > 2048
	)
		throw new Error(
			"Specify a single literal command per step, without shell syntax or control characters.",
		);
	let createdIn: string | undefined;
	if (command.includes(reference)) {
		const [resource, action, flag, repo, ...rest] = previous?.args ?? [];
		if (
			previous?.name !== "gh" ||
			resource !== "pr" ||
			action !== "create" ||
			!["-R", "--repo"].includes(flag) ||
			!repoPattern.test(repo) ||
			rest.some((arg) => /^(?:-R|--repo)/.test(arg)) ||
			!/^gh stack link (?:[1-9][0-9]* )+@created-pr$/.test(command)
		)
			throw new Error(
				"Use @created-pr only after gh pr create -R OWNER/REPO, as the last argument to gh stack link with numeric IDs.",
			);
		createdIn = repo;
	}
	return { command, name, args, target: hostTarget(cwd, name), createdIn };
}

// A remembered grant must not follow another repository via a PR URL, a
// second repo flag, an implicit remote, or a CLI option that launches a program.
function readRepository({ name, args, target }: Step) {
	if (
		name !== "gh" ||
		(process.env.GH_HOST && process.env.GH_HOST !== "github.com") ||
		target.executable.startsWith(target.identity.checkout.directory + path.sep)
	)
		return;
	const [resource, action, ...options] = args;
	const kind = resource + " " + action;
	const flags: Record<string, string[]> = {
		"pr view": ["--comments", "-c"],
		"pr checks": ["--required"],
		"pr diff": ["--name-only", "--patch"],
		"pr list": [],
		"run view": ["--log-failed", "--log"],
	};
	if (!Object.hasOwn(flags, kind)) return;
	let repo: string | undefined;
	let id = false;
	const seen = new Set<string>();
	for (let i = 0; i < options.length; i++) {
		const word = options[i];
		if (positiveId.test(word)) {
			if (id || kind === "pr list") return;
			id = true;
			continue;
		}
		if (seen.has(word)) return;
		seen.add(word);
		if (word === "-R" || word === "--repo") {
			if (repo) return;
			repo = options[++i];
			if (!repo || !repoPattern.test(repo)) return;
		} else if (word === "--json" && kind !== "pr diff") {
			if (!/^[a-zA-Z]+(?:,[a-zA-Z]+)*$/.test(options[++i] ?? "")) return;
		} else if (word === "--state" && kind === "pr list") {
			if (!["open", "closed", "merged", "all"].includes(options[++i])) return;
		} else if (!flags[kind].includes(word)) return;
	}
	return id || kind === "pr list" ? repo : undefined;
}

function bindOrigin(step: Step, cwd: string): Step {
	if (
		step.name !== "gh" ||
		!["pr", "run"].includes(step.args[0]) ||
		step.args.some((arg) => arg === "-R" || arg === "--repo")
	)
		return step;
	const probe = { ...step, args: [...step.args, "-R", "owner/repo"] };
	if (!readRepository(probe)) return step;
	const repo = githubOrigin(cwd);
	if (!repo || !repoPattern.test(repo)) return step;
	return {
		...step,
		args: [...step.args, "-R", repo],
		command: step.command + " -R " + repo,
	};
}

function hostPolicy(policy: ExecutionPolicy, step: Step) {
	const rule = prefixDecision(policy.rules, [step.name, ...step.args]);
	if (rule === "forbidden")
		throw new Error("Host command forbidden by execution policy.");
	const repo = readRepository(step);
	const trusted = !!(
		repo &&
		policy.github?.repositories.includes(repo) &&
		fs.realpathSync(policy.github.executable) === step.target.executable
	);
	if (policy.profile === "read-only" && !trusted)
		throw new Error("Read-only profile blocks unconfined host commands.");
	return { repo, rule, trusted };
}

function resolveStep(step: Step, stdout: string): Step {
	if (!step.createdIn) return step;
	const url = stdout.trim();
	const prefix = "https://github.com/" + step.createdIn + "/pull/";
	if (!url.startsWith(prefix) || !positiveId.test(url.slice(prefix.length)))
		throw new Error(
			"Expected one PR URL from the approved repository. Stack linking was not attempted.",
		);
	return {
		...step,
		command: step.command.replace(reference, url),
		args: [...step.args.slice(0, -1), url],
	};
}

const commandSchema = Type.String({ minLength: 1, maxLength: 2048 });
const once = "Run on host once";
const batch = "Run batch once";
const individual = "Review individually";

export function registerHostCommands(
	pi: ExtensionAPI,
	enqueue: <T>(fn: () => Promise<T>) => Promise<T>,
	checkDeny: (command: string, cwd: string) => Promise<void>,
) {
	let grants = new Map<string, Step["target"]>();
	pi.registerTool({
		name: "request_host_command",
		label: "Request host commands",
		description:
			"Ask the user to run one literal host command or an ordered batch. For scoped GitHub reads use gh pr view/checks/diff NUMBER, gh pr list, or gh run view ID. The origin is pinned unless -R OWNER/REPO is provided. No pipelines or shell expansion.",
		parameters: Type.Object({
			command: commandSchema,
			thenCommands: Type.Optional(
				Type.Array(commandSchema, {
					minItems: 1,
					maxItems: 4,
					description:
						"Additional literal steps for the same approval. After gh pr create -R OWNER/REPO ..., use gh stack link 123 @created-pr to insert only the created PR URL.",
				}),
			),
			reason: Type.String({ minLength: 1, maxLength: 300 }),
		}),
		async execute(
			_id,
			{ command, thenCommands = [], reason },
			signal,
			_update,
			ctx,
		) {
			const output: string[] = [];
			const result = (error?: string) => ({
				content: [
					{
						type: "text" as const,
						text: [...output, error].filter(Boolean).join("\n"),
					},
				],
				details: {},
				isError: error !== undefined,
			});
			if (!ctx.hasUI && thenCommands.length > 0)
				return result("Host commands require interactive approval.");
			if (!reason.trim() || controls.test(reason) || thenCommands.length > 4)
				return result("Specify a reason and at most five commands.");
			const session = grants;
			const interactive = ctx.hasUI;
			const cwd = ctx.cwd;
			const current = () =>
				session === grants &&
				!signal?.aborted &&
				ctx.cwd === cwd &&
				ctx.hasUI === interactive;
			try {
				const steps: Step[] = [];
				for (const line of [command, ...thenCommands])
					steps.push(parseStep(line, cwd, steps.at(-1)));
				const policy = executionPolicy();
				if (steps.length === 1) steps[0] = bindOrigin(steps[0], cwd);
				const decisions = steps.map((step) => hostPolicy(policy, step));
				const first = steps[0];
				const identity = first.target.identity;
				if (
					steps.some(
						(step) => !isDeepStrictEqual(step.target.identity, identity),
					)
				)
					return result("Checkout changed while preparing the commands.");
				const multiple = steps.length > 1;
				const repo =
					multiple || decisions[0].rule === "prompt"
						? undefined
						: decisions[0].repo;
				const remember = repo
					? "Allow GitHub reads for " + repo + " this session"
					: undefined;
				const select = async (items: Step[], choices: string[]) => {
					const location = path.relative(
						path.dirname(identity.checkout.directory),
						identity.working.directory,
					);
					const summary = [
						`Run outside the sandbox in ${JSON.stringify(location)}?`,
						...items.map((step, i) =>
							items.length === 1 ? step.command : `${i + 1}. ${step.command}`,
						),
						...(items.some((step) => step.createdIn)
							? [
									"@created-pr = the preceding command's verified GitHub PR URL.",
								]
							: []),
						`Reason: ${reason}`,
						"Full access to files, credentials and network. Output goes to the model.",
						...(items.some((step) =>
							step.target.executable.startsWith(
								identity.checkout.directory + path.sep,
							),
						)
							? ["Warning: executable inside this checkout."]
							: []),
						...(remember
							? [
									`Session reads: PRs, comments, diffs, checks and run logs in ${repo}.`,
								]
							: []),
					];
					const details = [
						`Directory: ${JSON.stringify(identity.working.directory)}`,
						`HEAD: ${identity.head || "unborn"}`,
						...items.map(
							(step) => `Executable: ${JSON.stringify(step.target.executable)}`,
						),
					];
					let expanded = false;
					while (current() && ctx.hasUI) {
						const toggle = expanded ? "Hide details" : "Show details";
						const choice = await ctx.ui.select(
							(expanded ? [...summary, ...details] : summary).join("\n"),
							[...choices, toggle],
						);
						if (choice !== toggle) return choice;
						expanded = !expanded;
					}
				};
				const decision = await enqueue(async () => {
					if (command !== first.command) await checkDeny(command, cwd);
					for (const step of steps) await checkDeny(step.command, cwd);
					if (!current()) return;
					if (
						repo &&
						ctx.hasUI &&
						isDeepStrictEqual(session.get(repo), first.target)
					)
						return once;
					if (repo && decisions[0].trusted) {
						const operation =
							first.args.slice(0, 2).join(" ") +
							(first.args.some((arg) => arg.startsWith("--log"))
								? " logs"
								: "");
						if (
							policy.reviewer !== "jev" ||
							(await reviewRead(ctx, operation, signal))
						)
							return once;
					}
					if (!ctx.hasUI || !current()) return;
					const choice = await select(
						steps,
						multiple
							? ["Deny", batch, individual]
							: [once, "Deny", ...(remember ? [remember] : [])],
					);
					if (!current()) return;
					if (remember && repo && choice === remember) {
						if (!isDeepStrictEqual(policy, executionPolicy())) return;
						if (
							!isDeepStrictEqual(first.target, hostTarget(cwd, first.name)) ||
							readRepository(first) !== repo
						)
							return;
						session.set(repo, first.target);
						return once;
					}
					return choice;
				});
				if (
					!current() ||
					!(multiple
						? decision === batch || decision === individual
						: decision === once)
				)
					return result("Host request denied or cancelled.");
				let stdout = "";
				for (const [i, raw] of steps.entries()) {
					const step = resolveStep(raw, stdout);
					if (decision === individual) {
						const approved = await enqueue(
							async () =>
								current() && (await select([step], [once, "Deny"])) === once,
						);
						if (!approved) return result("Remaining steps declined.");
					}
					if (command !== first.command) await checkDeny(command, cwd);
					await checkDeny(step.command, cwd);
					const active = executionPolicy();
					const actual = hostPolicy(active, step);
					if (
						!isDeepStrictEqual(policy, active) ||
						actual.trusted !== decisions[i].trusted ||
						(actual.rule === "prompt" &&
							decisions[i].rule !== "prompt" &&
							decision !== individual)
					)
						return result("Host request expired: execution policy changed.");
					if (
						!current() ||
						(repo && readRepository(step) !== repo) ||
						!isDeepStrictEqual(step.target, hostTarget(cwd, step.name))
					)
						return result(
							"Host request expired: session, checkout or executable changed.",
						);
					const run = await pi.exec(step.target.executable, step.args, {
						cwd: identity.working.directory,
						signal,
						timeout: 120_000,
						maxBuffer: 1024 * 1024,
					});
					stdout = run.stdout;
					output.push(
						[
							multiple ? "Step " + (i + 1) + "/" + steps.length : "",
							stdout,
							run.stderr,
							"Exit code: " + run.code,
						]
							.filter(Boolean)
							.join("\n"),
					);
					if (run.killed || run.code !== 0)
						return result(
							"Stopped. Check for partial effects before retrying.",
						);
				}
				return result();
			} catch (error) {
				return result((error as Error).message);
			}
		},
	});
	return () => {
		grants = new Map();
	};
}
