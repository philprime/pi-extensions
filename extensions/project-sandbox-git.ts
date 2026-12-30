import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { literalSimpleCommandWords } from "./bash-permission-parser.ts";

const diffOptions = [
	"--cached",
	"--staged",
	"--stat",
	"--shortstat",
	"--numstat",
	"--name-only",
	"--name-status",
	"--summary",
	"--patch",
	"--no-patch",
	"--check",
	"--quiet",
	"--exit-code",
	"--no-ext-diff",
	"--no-textconv",
	"--no-color",
	"-p",
	"-U0",
];
const historyOptions = [
	...diffOptions,
	"--oneline",
	"--graph",
	"--decorate",
	"--no-decorate",
	"--all",
	"--reverse",
	"--first-parent",
	"--no-merges",
	"--merges",
	"-s",
];
const options = new Map<string, readonly string[]>([
	[
		"status",
		[
			"--short",
			"--branch",
			"--porcelain",
			"--porcelain=v1",
			"--porcelain=v2",
			"--no-ahead-behind",
			"--untracked-files",
			"--untracked-files=no",
			"--untracked-files=normal",
			"--untracked-files=all",
			"-s",
			"-b",
			"-sb",
			"-bs",
			"-uno",
			"-unormal",
			"-uall",
			"-z",
		],
	],
	["diff", diffOptions],
	["log", historyOptions],
	["show", historyOptions],
	[
		"ls-files",
		[
			"--cached",
			"--deleted",
			"--modified",
			"--others",
			"--stage",
			"--unmerged",
			"--exclude-standard",
			"--full-name",
			"-c",
			"-d",
			"-m",
			"-o",
			"-s",
			"-u",
			"-z",
		],
	],
	[
		"rev-parse",
		[
			"--show-toplevel",
			"--show-prefix",
			"--show-cdup",
			"--git-dir",
			"--absolute-git-dir",
			"--git-common-dir",
			"--is-inside-work-tree",
			"--is-inside-git-dir",
			"--is-bare-repository",
			"--verify",
			"--quiet",
			"--short",
			"--abbrev-ref",
			"--symbolic-full-name",
			"--path-format=absolute",
			"--path-format=relative",
		],
	],
]);

export function gitInspection(command: string, cwd: string) {
	if (!/^git(?:[ \t]|$)/.test(command.trimStart())) return;
	const words = literalSimpleCommandWords(command);
	if (words?.[0] !== "git") return;
	let directory = cwd;
	let index = 1;
	while (
		words[index] === "--no-pager" ||
		words[index] === "--no-optional-locks" ||
		words[index] === "-C"
	) {
		if (words[index++] !== "-C") continue;
		const operand = words[index++];
		if (operand === undefined) return;
		directory = path.resolve(directory, operand);
	}
	const action = words[index++];
	const allowed = options.get(action);
	if (!allowed) return;
	const args = words.slice(index);
	const history = action === "log" || action === "show";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") break;
		if (!arg.startsWith("-") || allowed.includes(arg)) continue;
		if (arg === "-n" && history && /^\d+$/.test(args[i + 1] ?? "")) {
			i++;
			continue;
		}
		if (history && /^(?:-n?|--max-count=)\d+$|^--(?:format|pretty)=/.test(arg))
			continue;
		if (action === "diff" && /^-U\d+$/.test(arg)) continue;
		if (action === "rev-parse" && /^--short=\d+$/.test(arg)) continue;
		return;
	}
	return {
		cwd: directory,
		args: [
			"--no-pager",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			action,
			...(history || action === "diff"
				? ["--no-ext-diff", "--no-textconv"]
				: []),
			...args,
		],
	};
}

export function gitInspectionPaths(git: string, cwd: string, root: string) {
	const output = execFileSync(
		git,
		[
			"rev-parse",
			"--path-format=absolute",
			"--absolute-git-dir",
			"--git-common-dir",
		],
		{
			cwd,
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2_000,
		},
	)
		.replace(/\n$/, "")
		.split("\n");
	if (output.length !== 2)
		throw new Error(
			"Project sandbox could not resolve the checkout's Git metadata.",
		);
	const [directory, common] = output.map((entry) => fs.realpathSync(entry));
	const dotGit = path.join(root, ".git");
	const relative = path.relative(path.join(common, "worktrees"), directory);
	const linked =
		path.basename(common) === ".git" &&
		relative.length > 0 &&
		!relative.startsWith("..") &&
		!relative.includes(path.sep) &&
		fs.lstatSync(dotGit).isFile() &&
		fs.realpathSync(
			fs.readFileSync(path.join(directory, "gitdir"), "utf8").trimEnd(),
		) === dotGit;
	if (!(directory === dotGit && common === dotGit) && !linked)
		throw new Error(
			"Project sandbox supports only normal Git checkouts and standard linked worktrees.",
		);
	return {
		files: [
			dotGit,
			directory,
			common,
			...["HEAD", "index", "commondir", "gitdir", "config.worktree"].map(
				(name) => path.join(directory, name),
			),
			...["HEAD", "packed-refs", "config"].map((name) =>
				path.join(common, name),
			),
		],
		directories: [
			path.join(common, "objects"),
			path.join(common, "refs"),
			path.join(directory, "refs"),
		],
	};
}
