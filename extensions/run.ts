import { type ChildProcess, spawn } from "node:child_process";
import process from "node:process";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	projectSandboxEnabled,
	sandboxCheckout,
	sandboxLaunch,
} from "./project-sandbox.ts";

const MAX_LOG = 64 * 1024;
const MAX_WAIT_TIMEOUT = 2_147_483.647;
const KEY = Symbol.for("@philprime/pi-extensions/background-jobs");

type Status = "running" | "exited" | "stopped";
type Completion = { job: JobState; cursor: number };
type NotificationOwner = {
	session: string;
	send?: (completion: Completion) => void;
};
type Job = {
	name: string;
	command: string;
	cwd: string;
	projectRoot?: string;
	status: Status;
	child: ChildProcess | null;
	output: string;
	cursor: number;
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	notifications?: { owner: NotificationOwner; pending: Completion[] };
};
type Manager = { jobs: Map<string, Job> };
const jobSchema = Type.Object({
	name: Type.String(),
	status: Type.Unsafe<Status>({
		type: "string",
		enum: ["running", "exited", "stopped"],
	}),
	exitCode: Type.Union([Type.Integer(), Type.Null()]),
	exitSignal: Type.Union([Type.String(), Type.Null()]),
});
type JobState = Pick<Job, "name" | "status" | "exitCode" | "exitSignal">;
type ResultData = {
	job?: JobState;
	jobs?: JobState[];
	output?: string;
	cursor?: number;
	truncated?: boolean;
	timedOut?: boolean;
	error?: string;
};
type Result = { text: string; data: ResultData };

function manager(): Manager {
	const state = globalThis as typeof globalThis & { [KEY]?: Manager };
	if (!state[KEY]) state[KEY] = { jobs: new Map() };
	return state[KEY];
}

function registry(): Map<string, Job> {
	return manager().jobs;
}

function append(job: Job, text: string): void {
	job.cursor += text.length;
	let output = (job.output + text).slice(-MAX_LOG);
	const first = output.charCodeAt(0);
	if (first >= 0xdc00 && first <= 0xdfff) output = output.slice(1);
	job.output = output;
}

async function launch(job: Job): Promise<void> {
	const spec =
		job.projectRoot !== undefined
			? sandboxLaunch(job.command, job.cwd, job.projectRoot)
			: {
					file: process.env.SHELL ?? "/bin/sh",
					args: ["-lc", job.command],
					cwd: job.cwd,
					env: undefined,
				};
	const child = spawn(spec.file, spec.args, {
		cwd: spec.cwd,
		env: spec.env,
		stdio: ["ignore", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	job.child = child;
	child.stdout
		?.setEncoding("utf8")
		.on("data", (text: string) => append(job, text));
	child.stderr
		?.setEncoding("utf8")
		.on("data", (text: string) => append(job, text));
	child.on("close", (code, signal) => {
		if (job.child === child) {
			job.child = null;
			job.exitCode = code;
			job.exitSignal = signal;
			if (job.status === "running") {
				// A shell may exit after launching children that no longer hold its pipes.
				signalTree(child, "SIGTERM");
				job.status = "exited";
				job.notifications?.pending.push({
					job: jobState(job),
					cursor: job.cursor,
				});
				publishCompletions(job);
			}
		}
	});
	try {
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
	} catch (error) {
		job.child = null;
		job.status = "exited";
		throw error;
	}
}

function publishCompletions(job: Job): void {
	const notifications = job.notifications;
	const send = notifications?.owner.send;
	if (!notifications || !send) return;
	while (notifications.pending.length) {
		send(notifications.pending[0]);
		notifications.pending.shift();
	}
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (!child.pid) return;
	try {
		if (process.platform === "win32") child.kill(signal);
		else process.kill(-child.pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

async function terminate(job: Job): Promise<void> {
	const child = job.child;
	if (!child) return;
	job.status = "stopped";
	const closed = new Promise<void>((resolve) =>
		child.once("close", () => resolve()),
	);
	signalTree(child, "SIGTERM");
	const timer = setTimeout(() => signalTree(child, "SIGKILL"), 2000);
	try {
		await closed;
	} finally {
		clearTimeout(timer);
	}
}

function jobKey(name: string, root: string | undefined): string {
	return root === undefined ? name : JSON.stringify([root, name]);
}

function get(name: string, root: string | undefined): Job {
	const job = registry().get(jobKey(name, root));
	if (!job) throw new Error(`Unknown background job: ${name}`);
	return job;
}

export function backgroundJobCommand(
	name: string,
	sessionCwd: string,
): Pick<Job, "command" | "cwd"> {
	const { command, cwd } = get(
		name,
		projectSandboxEnabled() ? sandboxCheckout(sessionCwd) : undefined,
	);
	return { command, cwd };
}

function jobState({ name, status, exitCode, exitSignal }: Job): JobState {
	return { name, status, exitCode, exitSignal };
}

function status(job: JobState): string {
	const outcome = job.exitCode ?? job.exitSignal;
	return `${job.name}: ${job.status}${outcome === null ? "" : ` (${outcome})`}`;
}

function logs(job: Job, afterCursor?: number): Result {
	if (
		afterCursor !== undefined &&
		(!Number.isSafeInteger(afterCursor) ||
			afterCursor < 0 ||
			afterCursor > job.cursor)
	)
		throw new Error(
			`Use a log cursor returned by ${job.name} from 0 to ${job.cursor}.`,
		);
	const firstRetained = job.cursor - job.output.length;
	const offset = (afterCursor ?? 0) - firstRetained;
	const truncated = offset < 0;
	const output = stripVTControlCharacters(
		job.output.slice(Math.max(0, offset)),
	);
	const text =
		output ||
		(afterCursor === undefined
			? `No output from ${job.name}.`
			: `No new output from ${job.name}.`);
	return {
		text:
			afterCursor === undefined
				? text
				: `${text}\n[Log cursor: ${job.cursor}.${truncated ? " Earlier output was discarded." : ""}]`,
		data: { job: jobState(job), output, cursor: job.cursor, truncated },
	};
}

async function wait(
	job: Job,
	timeout: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_WAIT_TIMEOUT)
		throw new Error(
			`Wait timeout must be greater than 0 and at most ${MAX_WAIT_TIMEOUT} seconds.`,
		);
	signal?.throwIfAborted();
	const child = job.child;
	if (!child) return false;
	return new Promise<boolean>((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer);
			child.off("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const onClose = () => {
			cleanup();
			resolve(false);
		};
		const onAbort = () => {
			cleanup();
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			cleanup();
			resolve(true);
		}, timeout * 1000);
		child.once("close", onClose);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function perform(
	owner: NotificationOwner | undefined,
	action: string,
	name?: string,
	command?: string,
	cwd?: string,
	timeout = 30,
	signal?: AbortSignal,
	afterCursor?: number,
): Promise<Result> {
	const root = projectSandboxEnabled() ? sandboxCheckout(cwd ?? "") : undefined;
	if (action === "list") {
		const jobs = [...registry().values()].filter(
			(job) => job.projectRoot === root,
		);
		return {
			text: jobs.length ? jobs.map(status).join("\n") : "No background jobs.",
			data: { jobs: jobs.map(jobState) },
		};
	}
	if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name))
		throw new Error("Provide a job name using letters, numbers, _ or -.");
	if (action === "start") {
		if (!command?.trim() || !cwd)
			throw new Error("Usage: /bg start <name> <command>");
		const key = jobKey(name, root);
		if (registry().has(key))
			throw new Error(`Background job already exists: ${name}`);
		if (!owner) throw new Error("Background jobs require an active session.");
		const job: Job = {
			name,
			command,
			cwd,
			projectRoot: root,
			status: "running",
			child: null,
			output: "",
			cursor: 0,
			exitCode: null,
			exitSignal: null,
			notifications: { owner, pending: [] },
		};
		registry().set(key, job);
		try {
			await launch(job);
		} catch (error) {
			registry().delete(key);
			throw error;
		}
		return { text: `Started ${name}`, data: { job: jobState(job) } };
	}
	const job = get(name, root);
	if (action === "wait") {
		const timedOut = await wait(job, timeout, signal);
		return {
			text: timedOut
				? `Timed out waiting for ${job.name} after ${timeout} seconds. ${status(job)}`
				: status(job),
			data: { job: jobState(job), timedOut },
		};
	}
	if (action === "logs") return logs(job, afterCursor);
	if (action === "stop") {
		await terminate(job);
		job.status = "stopped";
		return { text: `Stopped ${name}`, data: { job: jobState(job) } };
	}
	if (action === "restart") {
		if (!owner) throw new Error("Background jobs require an active session.");
		job.notifications ??= { owner, pending: [] };
		await terminate(job);
		job.status = "running";
		job.exitCode = null;
		job.exitSignal = null;
		try {
			await launch(job);
		} catch (error) {
			job.status = "exited";
			throw error;
		}
		return { text: `Restarted ${name}`, data: { job: jobState(job) } };
	}
	throw new Error(`Unknown background action: ${action}`);
}

export default function runExtension(pi: ExtensionAPI): void {
	let owner: NotificationOwner | undefined;
	pi.on("session_start", (_event, ctx) => {
		owner = {
			session:
				ctx.sessionManager.getSessionFile() ??
				ctx.sessionManager.getSessionId(),
			send(completion) {
				pi.sendMessage(
					{
						customType: "background-job-completed",
						content: `Background job ${status(completion.job)}.\nLogs: /bg logs ${completion.job.name} (final cursor ${completion.cursor}).`,
						display: true,
						details: completion,
					},
					{ triggerTurn: false },
				);
			},
		};
		let root: string | undefined;
		if (projectSandboxEnabled()) {
			try {
				root = sandboxCheckout(ctx.cwd);
			} catch {
				return;
			}
		}
		for (const job of registry().values()) {
			if (
				job.projectRoot !== root ||
				job.notifications?.owner.session !== owner.session
			)
				continue;
			job.notifications.owner = owner;
			publishCompletions(job);
		}
	});
	pi.on("session_shutdown", async (event) => {
		// Jobs survive runtime replacement, but session-bound APIs do not.
		if (owner) owner.send = undefined;
		owner = undefined;
		if (event.reason !== "quit") return;
		const jobs = [...registry().values()];
		await Promise.all(jobs.map(terminate));
		registry().clear();
	});

	pi.registerCommand("bg", {
		description:
			"Manage background jobs: start <name> <command>, list, logs <name>, wait <name> [timeout-seconds], restart <name>, stop <name>",
		handler: async (args, ctx) => {
			const [, action = "", name, command] =
				args.trim().match(/^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/) ?? [];
			try {
				const result = await perform(
					owner,
					action,
					name,
					command,
					ctx.cwd,
					action === "wait" && command !== undefined
						? Number(command)
						: undefined,
				);
				if (ctx.hasUI) ctx.ui.notify(result.text, "info");
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify((error as Error).message, "error");
			}
		},
	});

	pi.registerTool({
		name: "background",
		label: "Background Jobs",
		description:
			"Start, list, inspect logs, wait for completion, restart or stop named background shell jobs. Logs return a cursor for incremental reads. Wait reports job status, exit code or signal, and whether the wait timed out. Completions notify the starting session without triggering a model turn. Jobs stop when Pi exits. Starting or restarting uses Bash permission rules.",
		promptSnippet:
			"Run long-running development commands as managed background jobs with inspectable logs.",
		promptGuidelines: [
			"Use background rather than bash for intentionally long-running commands such as development servers and watchers. Do not launch them with shell backgrounding, nohup, or detached processes. Use bash for ordinary commands that finish on their own.",
			"Give each job a descriptive name. Use background list and logs to check its state and recent output, restart to relaunch it, and stop when it is no longer needed. For incremental logs, start with afterCursor: 0, then pass the returned cursor as afterCursor on subsequent calls. Use wait with a timeout in seconds to await completion without polling. A timeout or cancellation ends only the wait and leaves the job running. Starting or restarting through this tool uses the same permission rules and approval flow as bash.",
		],
		parameters: Type.Object({
			action: Type.Unsafe<
				"start" | "list" | "logs" | "wait" | "restart" | "stop"
			>({
				type: "string",
				enum: ["start", "list", "logs", "wait", "restart", "stop"],
			}),
			name: Type.Optional(
				Type.String({ description: "Job name for actions other than list." }),
			),
			command: Type.Optional(
				Type.String({ description: "Shell command for start." }),
			),
			afterCursor: Type.Optional(
				Type.Integer({
					minimum: 0,
					description:
						"For logs: the cursor from the previous logs result. Omit for the retained log tail.",
				}),
			),
			timeout: Type.Optional(
				Type.Number({
					description:
						"Timeout in seconds for wait (default: 30). Does not stop the job.",
					exclusiveMinimum: 0,
					maximum: MAX_WAIT_TIMEOUT,
				}),
			),
		}),
		outputSchema: Type.Object({
			job: Type.Optional(jobSchema),
			jobs: Type.Optional(Type.Array(jobSchema)),
			output: Type.Optional(Type.String()),
			cursor: Type.Optional(Type.Integer()),
			truncated: Type.Optional(Type.Boolean()),
			timedOut: Type.Optional(Type.Boolean()),
			error: Type.Optional(Type.String()),
		}),
		async execute(
			_id,
			{ action, name, command, timeout, afterCursor },
			signal,
			_onUpdate,
			ctx,
		) {
			try {
				signal?.throwIfAborted();
				const { text, data } = await perform(
					owner,
					action,
					name,
					command,
					ctx.cwd,
					timeout,
					signal,
					afterCursor,
				);
				return {
					content: [{ type: "text", text }],
					details: {},
					structuredContent: data,
				};
			} catch (error) {
				const text = (error as Error).message;
				return {
					content: [{ type: "text", text }],
					details: {},
					structuredContent: { error: text },
					isError: true,
				};
			}
		},
	});
}
