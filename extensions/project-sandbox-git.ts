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
	const diff = action === "diff";
	let operandsOnly = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!operandsOnly && arg === "--") {
			if (!diff) break;
			operandsOnly = true;
			continue;
		}
		if (operandsOnly || !arg.startsWith("-")) {
			// Git can infer --no-index from filesystem operands even after --.
			if (
				diff &&
				(!arg ||
					arg === "-" ||
					path.isAbsolute(arg) ||
					arg.split("/").includes(".."))
			)
				return;
			continue;
		}
		if (allowed.includes(arg)) continue;
		if (arg === "-n" && history && /^\d+$/.test(args[i + 1] ?? "")) {
			i++;
			continue;
		}
		if (history && /^(?:-n?|--max-count=)\d+$|^--(?:format|pretty)=/.test(arg))
			continue;
		if (diff && /^-U\d+$/.test(arg)) continue;
		if (action === "rev-parse" && /^--short=\d+$/.test(arg)) continue;
		return;
	}
	return {
		cwd: directory,
		diff,
		args: [
			"--no-pager",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			action,
			...(history || diff ? ["--no-ext-diff", "--no-textconv"] : []),
			...args,
		],
	};
}

function checkoutMarker(cwd: string) {
	let root = fs.realpathSync(cwd);
	while (true) {
		try {
			const marker = fs.lstatSync(path.join(root, ".git"));
			return { root, marker };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const parent = path.dirname(root);
		if (parent === root) throw new Error("Missing checkout .git marker.");
		root = parent;
	}
}

export function resolveGitCheckout(git: string, cwd: string) {
	// Start from the checkout layout; core.worktree is not a permission boundary.
	const { root, marker } = checkoutMarker(cwd);
	const output = execFileSync(
		git,
		[
			"rev-parse",
			"--path-format=absolute",
			"--show-toplevel",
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
	if (output.length !== 3 || !output.every((entry) => path.isAbsolute(entry)))
		throw new Error(
			"Project sandbox could not resolve the checkout's Git metadata.",
		);
	const [reported, directory, common] = output.map((entry) =>
		fs.realpathSync(entry),
	);
	if (reported !== root)
		throw new Error("Git worktree root does not match layout.");
	const dotGit = path.join(root, ".git");
	const normal =
		marker.isDirectory() && directory === dotGit && common === dotGit;
	const backlink = path.join(directory, "gitdir");
	const linked =
		marker.isFile() &&
		path.basename(common) === ".git" &&
		path.dirname(directory) === path.join(common, "worktrees") &&
		fs.lstatSync(backlink).isFile() &&
		fs.realpathSync(
			path.resolve(
				directory,
				fs.readFileSync(backlink, "utf8").replace(/\r?\n$/, ""),
			),
		) === dotGit;
	if (!normal && !linked)
		throw new Error(
			"Project sandbox supports only normal Git checkouts and standard linked worktrees.",
		);
	return { root, directory, common };
}

export function gitInspectionPaths({
	root,
	directory,
	common,
}: ReturnType<typeof resolveGitCheckout>) {
	const dotGit = path.join(root, ".git");
	return {
		files: [
			dotGit,
			directory,
			common,
			...["HEAD", "index", "commondir", "gitdir", "config.worktree"].map(
				(name) => path.join(directory, name),
			),
			path.join(common, "info", "exclude"),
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
