import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	BashPermissionRequest,
	BashPermissionResult,
} from "./bash-permission-check.ts";

const PR_FEEDBACK_SCRIPT = fileURLToPath(
	new URL("../skills/fix-pr/scripts/fetch-pr-feedback.sh", import.meta.url),
);

const RESEARCH_CLI_ALLOW_RULES = [
	"apple-docs --help",
	"apple-docs -h",
	"apple-docs --version",
	"apple-docs help:*",
	"apple-docs technologies list:*",
	"apple-docs types list:*",
	"apple-docs types search:*",
	"apple-docs types view:*",
	"apple-docs support view:*",
	"apple-docs support articles list:*",
	"apple-docs support guides list:*",
	"apple-docs support guides contents:*",
	"apple-docs support glossary list:*",
	"apple-docs support glossary view:*",
	"apple-docs support terms list:*",
	"apple-docs support terms view:*",
	"apple-docs agent skills list:*",
	"apple-docs agent skills get:*",
	"gh kit --help",
	"gh kit help:*",
	"gh kit pr --help",
	"gh kit workflows --help",
	"gh kit agent --help",
	"gh kit agent skills --help",
	"gh kit pr comments:*",
	"gh kit repo file view --help",
	"gh kit workflows logs:*",
	"gh kit agent skills list:*",
	"gh kit agent skills get:*",
];

// Built-in low-risk commands that are always safe to run automatically,
// even without a project allow rule. Keep this list free of any command that
// can mutate the working tree, delete data, or publish information.
export const DEFAULT_ALLOW_RULES: string[] = [
	...RESEARCH_CLI_ALLOW_RULES,
	// Read-only linting and stdout formatting, constrained by isBlockedCommand.
	"actionlint:*",
	"clang-format:*",
	"shellcheck:*",
	"plutil:*",
	"xmllint:*",
	// File and directory inspection
	"cat:*",
	"head:*",
	"tail:*",
	"nl:*",
	"wc:*",
	"ls:*",
	"pwd",
	"find:*",
	"stat:*",
	"file:*",
	"strings:*",
	"nm:*",
	"tree:*",
	"realpath:*",
	"basename:*",
	"dirname:*",
	"readlink:*",
	"du:*",
	"df:*",
	"size:*",
	// Search and text processing
	"rg:*",
	"grep:*",
	"sed:*",
	"sort:*",
	"uniq:*",
	"comm:*",
	"cmp:*",
	"cut:*",
	"tr:*",
	"diff:*",
	"jq:*",
	"yq:*",
	"col:*",
	"colrm:*",
	"column:*",
	"expand:*",
	"unexpand:*",
	"fold:*",
	"paste:*",
	"join:*",
	"rev:*",
	// Miscellaneous low-risk utilities
	"date:*",
	"echo:*",
	"sleep:*",
	"true",
	"test:*",
	"command -v:*",
	"which:*",
	"uname:*",
	"base64:*",
	"shasum:*",
	"cksum:*",
	"sum:*",
	"sw_vers:*",
	"getconf:*",
	"pagesize",
	"uptime:*",
	"vm_stat:*",
	"id:*",
	"groups:*",
	"whoami",
	"uuidgen:*",
	// With arguments, arch can execute another program.
	"arch",
	// Read-only Simulator inspection
	"xcrun simctl appinfo:*",
	"xcrun simctl get_app_container:*",
	"xcrun simctl getenv:*",
	"xcrun simctl help:*",
	"xcrun simctl list:*",
	"xcrun simctl listapps:*",
	"xcrun simctl pbpaste:*",
	// Read-only git inspection
	"git status:*",
	"git log:*",
	"git diff:*",
	"git range-diff:*",
	"git show:*",
	"git blame:*",
	"git grep:*",
	"git describe:*",
	"git rev-parse:*",
	"git rev-list:*",
	"git merge-base:*",
	"git check-ignore:*",
	"git ls-files:*",
	"git ls-tree:*",
	"git ls-remote:*",
	"git show-ref:*",
	"git reflog",
	"git reflog show:*",
	"git reflog list:*",
	"git stash list:*",
	"git stash show:*",
	"git worktree list:*",
	// Read-only GitHub CLI inspection
	"gh --help",
	"gh -h",
	"gh help:*",
	"gh api user --jq '.login'",
	"gh gist list:*",
	"gh gist view:*",
	"gh org list:*",
	"gh project field-list:*",
	"gh project item-list:*",
	"gh project list:*",
	"gh project view:*",
	"gh workflow list:*",
	"gh workflow view:*",
	"gh ruleset check:*",
	"gh ruleset list:*",
	"gh ruleset view:*",
	"gh cache list:*",
	"gh pr view:*",
	"gh pr list:*",
	"gh pr diff:*",
	"gh pr checks:*",
	"gh pr status:*",
	"gh repo view:*",
	"gh issue view:*",
	"gh issue list:*",
	"gh issue status:*",
	"gh run view:*",
	"gh run list:*",
	"gh run watch:*",
	"gh release view:*",
	"gh release list:*",
	"gh search:*",
	"gh label list:*",
	"gh auth status:*",
	// Read-only Sentry inspection
	"sentry --help",
	"sentry -h",
	"sentry --version",
	"sentry -v",
	"sentry help:*",
	"sentry docs:*",
	"sentry auth status:*",
	"sentry auth whoami:*",
	"sentry agent-conversation list:*",
	"sentry agent-conversation view:*",
	"sentry alert issues list:*",
	"sentry alert issues view:*",
	"sentry alert metrics list:*",
	"sentry alert metrics view:*",
	"sentry debug-files check:*",
	"sentry debug-files find:*",
	"sentry debug-files print-sources:*",
	"sentry feedback list:*",
	"sentry feedback view:*",
	"sentry monitor list:*",
	"sentry platform list:*",
	"sentry sourcemap resolve:*",
	"sentry status:*",
	"sentry info:*",
	"sentry dsn list:*",
	"sentry dsn ls:*",
	"sentry proguard uuid:*",
	"sentry cli completion:*",
	"sentry cli defaults",
	"sentry cli fix --dry-run",
	"sentry cli import --dry-run",
	"sentry cli import -n",
	"sentry cli upgrade --check",
	"sentry dashboard list:*",
	"sentry dashboard view:*",
	"sentry dashboard revisions:*",
	"sentry org list:*",
	"sentry org view:*",
	"sentry project list:*",
	"sentry project view:*",
	"sentry replay list:*",
	"sentry replay view:*",
	"sentry release list:*",
	"sentry release view:*",
	"sentry release deploys:*",
	"sentry release propose-version:*",
	"sentry repo list:*",
	"sentry team list:*",
	"sentry issue list:*",
	"sentry issue events:*",
	"sentry issue view:*",
	"sentry event list:*",
	"sentry event view:*",
	"sentry explore:*",
	"sentry log list:*",
	"sentry log view:*",
	"sentry span list:*",
	"sentry span view:*",
	"sentry trace list:*",
	"sentry trace view:*",
	"sentry trace logs:*",
	"sentry trial list:*",
	"sentry schema:*",
	// Read-only dependency inspection
	"bundle info:*",
	"bundle show:*",
];

// Commands that must never be auto-allowed, even when a broad allow rule such
// as `git *` or `gh *` matches. These either publish information or destroy
// data. Blocked commands still prompt for explicit approval.
const BLOCKED_FIRST_WORDS = new Set(["rm", "rmdir", "shred"]);
const BLOCKED_GIT_SUBCOMMANDS = new Set(["push", "reset", "clean", "rm"]);
const BLOCKED_GH_ACTIONS = new Set([
	"create",
	"merge",
	"close",
	"reopen",
	"delete",
	"edit",
	"comment",
	"review",
	"ready",
]);

function escapeRegExp(value: string): string {
	return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

export function globMatches(pattern: string, command: string): boolean {
	const regex = new RegExp(
		`^${pattern.split("*").map(escapeRegExp).join(".*")}$`,
	);
	return regex.test(command);
}

function commandMatchesRule(command: string, rule: string): boolean {
	if (rule.endsWith(":*")) {
		const prefix = rule.slice(0, -2);
		return command === prefix || command.startsWith(`${prefix} `);
	}

	if (rule.endsWith(" *")) {
		const prefix = rule.slice(0, -2);
		return command === prefix || command.startsWith(`${prefix} `);
	}

	if (rule.includes("*")) {
		return globMatches(rule, command);
	}

	return command === rule;
}

function splitShellCommands(command: string): string[] | undefined {
	const commands: string[] = [];
	let quote: "'" | '"' | undefined;
	let start = 0;

	const addCommand = (end: number) => {
		const current = command.slice(start, end).trim();
		if (current) commands.push(current);
	};

	for (let index = 0; index < command.length; index++) {
		const character = command[index];

		if (quote === "'") {
			if (character === "'") quote = undefined;
			continue;
		}

		if (character === "\\") {
			if (command[index + 1] !== "\n") return undefined;
			index++;
			continue;
		}

		if (quote === '"') {
			if (character === "$" || character === "`") return undefined;
			if (character === '"') quote = undefined;
			continue;
		}

		if (character === "$" || character === "`") return undefined;
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}

		if (
			(character === "$" && command[index + 1] === "'") ||
			(character === "<" && command[index + 1] === "<") ||
			character === "`" ||
			character === "(" ||
			character === ")" ||
			(character === "$" && command[index + 1] === "(")
		) {
			return undefined;
		}

		if (character === "<" || character === ">") {
			const length = benignRedirectionLength(command, index);
			if (length > 0) {
				index += length - 1;
				continue;
			}
		}

		if (
			character === "\n" ||
			character === ";" ||
			character === "|" ||
			character === "&"
		) {
			addCommand(index);
			if (
				(character === "|" || character === "&") &&
				command[index + 1] === character
			)
				index++;
			start = index + 1;
		}
	}

	if (quote !== undefined) return undefined;
	addCommand(command.length);
	return commands;
}

function benignRedirectionLength(command: string, index: number): number {
	const boundary = (end: number): number => {
		const next = command[end];
		return next === undefined || /[\s|;&<>()]/.test(next) ? end - index : 0;
	};

	if (command[index + 1] === "&") {
		let end = index + 2;
		if (command[end] === "-") {
			end++;
		} else {
			while (command[end] >= "0" && command[end] <= "9") end++;
			if (end === index + 2) return 0;
		}
		return boundary(end);
	}

	if (command.startsWith("/dev/null", index + 1)) {
		return boundary(index + 1 + "/dev/null".length);
	}

	return 0;
}

interface ParsedShellCommand {
	command: string;
	outputPaths: string[];
}

function parseRedirectionTarget(
	command: string,
	start: number,
): { end: number; value: string } | undefined {
	let quote: "'" | '"' | undefined;
	let value = "";
	let index = start;

	for (; index < command.length; index++) {
		const character = command[index];
		if (quote === "'") {
			if (character === "'") quote = undefined;
			else value += character;
			continue;
		}
		if (quote === '"') {
			if (character === '"') quote = undefined;
			else if (character === "$" || character === "`") return undefined;
			else if (character === "\\") {
				if (++index >= command.length) return undefined;
				value += command[index];
			} else value += character;
			continue;
		}
		if (/\s/.test(character) || "|;&<>".includes(character)) break;
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (character === "\\") {
			if (++index >= command.length) return undefined;
			value += command[index];
			continue;
		}
		if ("$`*?[]{}~".includes(character)) return undefined;
		value += character;
	}

	if (quote !== undefined || value.length === 0) return undefined;
	return { end: index, value };
}

function parseOutputRedirections(
	command: string,
): ParsedShellCommand | undefined {
	let quote: "'" | '"' | undefined;
	let lastCopiedIndex = 0;
	let executableCommand = "";
	const outputPaths: string[] = [];

	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		if (character === "\\" && quote !== "'") {
			index++;
			continue;
		}
		if (quote === "'") {
			if (character === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (character === '"') quote = undefined;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (character === "<" || (character === "$" && command[index + 1] === "'"))
			return undefined;
		if (character !== ">") continue;

		let redirectionStart = index;
		while (
			redirectionStart > 0 &&
			/[0-9]/.test(command[redirectionStart - 1])
		) {
			redirectionStart--;
		}
		if (
			redirectionStart > 0 &&
			!/[\s|;&]/.test(command[redirectionStart - 1])
		) {
			redirectionStart = index;
		}
		executableCommand += command.slice(lastCopiedIndex, redirectionStart);

		const benignLength = benignRedirectionLength(command, index);
		if (benignLength > 0 && command[index + 1] === "&") {
			index += benignLength - 1;
			lastCopiedIndex = index + 1;
			continue;
		}

		let targetStart = index + (command[index + 1] === ">" ? 2 : 1);
		while (/\s/.test(command[targetStart] ?? "")) targetStart++;
		const target = parseRedirectionTarget(command, targetStart);
		if (!target) return undefined;
		if (target.value !== "/dev/null") outputPaths.push(target.value);
		index = target.end - 1;
		lastCopiedIndex = target.end;
	}

	if (quote !== undefined) return undefined;
	executableCommand += command.slice(lastCopiedIndex);
	return { command: executableCommand.trim(), outputPaths };
}

function isPathInsideProject(filePath: string, cwd: string): boolean {
	const relativePath = path.relative(
		path.resolve(cwd),
		path.resolve(cwd, filePath),
	);
	return (
		relativePath.length > 0 &&
		!path.isAbsolute(relativePath) &&
		!relativePath.split(path.sep).some((part) => part.startsWith("."))
	);
}

function hasSymlinkComponent(filePath: string, cwd: string): boolean {
	const relativePath = path.relative(
		path.resolve(cwd),
		path.resolve(cwd, filePath),
	);
	let currentPath = path.resolve(cwd);
	for (const part of relativePath.split(path.sep)) {
		currentPath = path.join(currentPath, part);
		try {
			if (fs.lstatSync(currentPath).isSymbolicLink()) return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			return true;
		}
	}
	return false;
}

function isExistingIgnoredFile(filePath: string, cwd: string): boolean {
	const resolvedPath = path.resolve(cwd, filePath);
	if (!fs.existsSync(resolvedPath)) return true;
	try {
		const stats = fs.statSync(resolvedPath);
		if (!stats.isFile() || stats.nlink !== 1) return false;
	} catch {
		return false;
	}
	return (
		spawnSync(
			"git",
			["check-ignore", "--quiet", "--", path.relative(cwd, resolvedPath)],
			{ cwd, stdio: "ignore" },
		).status === 0
	);
}

function isSafeOutputPath(filePath: string, cwd: string): boolean {
	if (isPathInsideProject(filePath, cwd)) {
		return (
			!hasSymlinkComponent(filePath, cwd) &&
			isExistingIgnoredFile(filePath, cwd)
		);
	}

	const resolvedPath = path.resolve(cwd, filePath);
	try {
		// /tmp itself is a system symlink on macOS. Trust that root, but not
		// symlinks beneath it that could redirect writes elsewhere.
		const temporaryRoot = ["/tmp", fs.realpathSync("/tmp")].find((root) =>
			isPathInsideProject(resolvedPath, root),
		);
		if (!temporaryRoot || hasSymlinkComponent(resolvedPath, temporaryRoot)) {
			return false;
		}
	} catch {
		return false;
	}

	try {
		const stats = fs.lstatSync(resolvedPath);
		return stats.isFile() && stats.nlink === 1;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function parsedSimpleShellCommand(
	command: string,
	cwd: string,
): ParsedShellCommand | undefined {
	const commands = splitShellCommands(command);
	if (commands?.length !== 1 || commands[0] !== command.trim())
		return undefined;
	const parsed = parseOutputRedirections(command);
	if (
		!parsed?.outputPaths.every((filePath) => isSafeOutputPath(filePath, cwd))
	) {
		return undefined;
	}
	return parsed;
}

function gitSubcommand(words: string[]): string | undefined {
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (
			word === "-C" ||
			word === "-c" ||
			word === "--git-dir" ||
			word === "--work-tree"
		) {
			index++;
			continue;
		}
		if (
			word.startsWith("--git-dir=") ||
			word.startsWith("--work-tree=") ||
			word.startsWith("-c")
		)
			continue;
		if (word.startsWith("-")) continue;
		return word;
	}

	return undefined;
}

function isReadOnlyManCommand(words: string[]): boolean {
	if (words[0] !== "man") return false;
	// Never inherit a configurable pager or permit custom manual files/options.
	let index: number;
	if (words[1] === "-P" && words[2] === "cat") index = 3;
	else if (words[1] === "-w") index = 2;
	else return false;
	if (/^[1-9][A-Za-z0-9]*$/.test(words[index] ?? "")) index++;
	return (
		index < words.length &&
		words
			.slice(index)
			.every((word) => /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(word))
	);
}

function isReadOnlyGhStackCommand(words: string[]): boolean {
	if (words[0] !== "gh" || words[1] !== "stack") return false;
	const args = words.slice(2);
	if (args.length === 0) return true;
	if (
		args.length === 1 &&
		["--help", "-h", "--version", "-v"].includes(args[0])
	)
		return true;
	if (args[0] === "help")
		return args.slice(1).every((word) => /^[a-z][a-z-]*$/.test(word));
	if (
		args.length === 2 &&
		/^[a-z][a-z-]*$/.test(args[0]) &&
		["--help", "-h"].includes(args[1])
	)
		return true;
	return (
		args[0] === "view" &&
		hasOnlyInspectionOptions(
			args.slice(1),
			["--json", "--short", "-s"],
			{},
			false,
		)
	);
}

function isReadOnlyResearchCliHelpCommand(words: string[]): boolean {
	if (!["-h", "--help"].includes(words.at(-1) ?? "")) return false;
	const commandWords = words.slice(0, -1);
	if (!commandWords.every((word) => /^[a-z][a-z-]*$/.test(word))) return false;
	const command = commandWords.join(" ");
	return RESEARCH_CLI_ALLOW_RULES.some((rule) => {
		const prefix = rule.replace(/(?::\*| --help| -h)$/, "");
		return prefix === command || prefix.startsWith(`${command} `);
	});
}

function isReadOnlyAppleDocsCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (!words || words[0] !== "apple-docs") return false;
	if (words.some((word) => word.startsWith("@"))) return false;
	while (words[1] === "--verbose") words.splice(1, 1);
	if (
		(words.length === 2 && ["-h", "--help", "--version"].includes(words[1])) ||
		isReadOnlyResearchCliHelpCommand(words)
	)
		return true;
	if (words[1] === "help")
		return words.slice(2).every((word) => /^[a-z][a-z-]*$/.test(word));

	const flags = ["--verbose", "--version", "-h", "--help"];
	if (words.slice(1, 3).join(" ") === "agent skills") {
		return (
			["list", "get"].includes(words[3]) &&
			hasOnlyInspectionOptions(words.slice(4), flags, {}, words[3] === "get")
		);
	}
	flags.push("--agent", "--json", "--non-interactive");
	if (words[1] === "technologies" && words[2] === "list")
		return hasOnlyInspectionOptions(words.slice(3), flags, {}, false);
	if (words[1] === "types")
		return (
			["list", "search", "view"].includes(words[2]) &&
			hasOnlyInspectionOptions(
				words.slice(3),
				flags,
				{ "--technology": null },
				words[2] !== "list",
			)
		);
	if (words[1] !== "support") return false;
	if (words[2] === "view")
		return hasOnlyInspectionOptions(
			words.slice(3),
			flags,
			{ "--path": null },
			false,
		);
	const supportOptions: Record<string, Record<string, null>> = {
		"articles list": { "--category": null },
		"guides list": {},
		"guides contents": { "--name": null },
		"glossary list": { "--query": null },
		"glossary view": { "--term": null },
		"terms list": { "--category": null },
		"terms view": { "--name": null },
	};
	const subcommand = words.slice(2, 4).join(" ");
	return (
		Object.hasOwn(supportOptions, subcommand) &&
		hasOnlyInspectionOptions(
			words.slice(4),
			flags,
			supportOptions[subcommand],
			false,
		)
	);
}

function isReadOnlyPrFeedbackCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalLintWords(command);
	if (words?.[0] !== PR_FEEDBACK_SCRIPT) return false;
	return (
		words.length === 1 ||
		(words.length === 2 && words[1] === "--help") ||
		(words.length === 3 &&
			words[1] === "--pr" &&
			/^[1-9][0-9]*$/.test(words[2]))
	);
}

function isReadOnlyGhKitRepoFileViewCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalLintWords(command);
	if (
		!words ||
		!["gh", "kit", "repo", "file", "view"].every(
			(word, index) => words[index] === word,
		)
	)
		return false;

	const literalValue = /^[^@-]/;
	let paths = 0;
	return (
		hasOnlyInspectionOptions(
			words.slice(5),
			[],
			{ "-R": literalValue, "--repo": literalValue, "--ref": literalValue },
			(word) => literalValue.test(word) && ++paths === 1,
		) && paths === 1
	);
}

function isReadOnlyGhHelpCommand(words: string[]): boolean {
	if (
		words[0] === "gh" &&
		words.length === 2 &&
		["-h", "--help"].includes(words[1])
	)
		return true;
	return (
		words[0] === "gh" &&
		words.length >= 3 &&
		words.length <= 4 &&
		["--help", "-h"].includes(words[words.length - 1]) &&
		[
			"api",
			"auth",
			"cache",
			"gist",
			"issue",
			"label",
			"org",
			"pr",
			"project",
			"release",
			"repo",
			"ruleset",
			"run",
			"search",
			"status",
			"workflow",
		].includes(words[1]) &&
		words.slice(1, -1).every((word) => /^[a-z][a-z-]*$/.test(word))
	);
}

function isGhRepoListCommand(words: string[]): boolean {
	return (
		words[0] === "gh" &&
		words[1] === "repo" &&
		["list", "ls"].includes(words[2])
	);
}

function isReadOnlyGhRepoListCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalLintWords(command);
	if (!words || !isGhRepoListCommand(words)) return false;
	const flags = [
		"--archived",
		"--fork",
		"--no-archived",
		"--source",
		"--help",
		"-h",
	];
	const options = words.slice(3).map((word) => {
		const flag = word.replace(/=(?:true|false)$/, "");
		if (flags.includes(flag) && flag !== "-h") return flag;
		return word.replace(/^(-[Llt])([^=].*)$/, "$1=$2");
	});
	const limit = /^[1-9]\d*$/;
	let hasOwner = false;
	return hasOnlyInspectionOptions(
		options,
		flags,
		{
			"-L": limit,
			"--limit": limit,
			"-l": null,
			"--language": null,
			"--topic": null,
			"--visibility": ["public", "private", "internal"],
			"--json": /^[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*)*$/,
			// gh's jq formatter can read the process environment.
			"-t": null,
			"--template": null,
		},
		(word) => {
			if (hasOwner || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(word))
				return false;
			hasOwner = true;
			return true;
		},
	);
}

function isReadOnlyApiHelpCommand(words: string[]): boolean {
	return (
		(words[0] === "gh" || words[0] === "sentry") &&
		words[1] === "api" &&
		(words.length === 3 || (words.length === 4 && !words[2].startsWith("-"))) &&
		["--help", "-h"].includes(words[words.length - 1])
	);
}

function isReadOnlyApiCommand(words: string[]): boolean {
	const cli = words[0];
	if ((cli !== "gh" && cli !== "sentry") || words[1] !== "api") return false;

	let endpoint: string | undefined;
	for (let index = 2; index < words.length; index++) {
		const word = words[index];
		const equalsIndex = word.startsWith("-") ? word.indexOf("=") : -1;
		const attachedShortValue = cli === "gh" && /^-[Xq].+/.test(word);
		const option = attachedShortValue
			? word.slice(0, 2)
			: equalsIndex < 0
				? word
				: word.slice(0, equalsIndex);
		const inlineValue = attachedShortValue
			? word.slice(2).replace(/^=/, "")
			: equalsIndex < 0
				? undefined
				: word.slice(equalsIndex + 1);
		if (option === "--method" || option === "-X") {
			if ((inlineValue ?? words[++index])?.toUpperCase() !== "GET")
				return false;
			continue;
		}
		if (
			(cli === "gh" && (option === "--jq" || option === "-q")) ||
			(cli === "sentry" && option === "--fields")
		) {
			const value = inlineValue ?? words[++index];
			if (!value || value.startsWith("-")) return false;
			continue;
		}
		if (
			(cli === "gh" &&
				["--paginate", "--slurp", "--silent", "--include", "-i"].includes(
					option,
				)) ||
			(cli === "sentry" && ["--json", "--silent"].includes(option))
		) {
			if (
				inlineValue !== undefined &&
				(cli !== "gh" || !["true", "false"].includes(inlineValue))
			)
				return false;
			continue;
		}
		if (word.startsWith("-") || word.startsWith("@") || endpoint !== undefined)
			return false;
		endpoint = word;
	}

	return (
		endpoint !== undefined &&
		!/^\/?graphql(?:[?#]|$)/i.test(endpoint) &&
		!/^https?:\/\//i.test(endpoint)
	);
}

// Reject unknown options, including provider/engine loading and output paths.
// Values are consumed here so a filename cannot masquerade as another option.
function hasOnlyInspectionOptions(
	words: string[],
	flags: string[],
	valueOptions: Record<string, readonly string[] | RegExp | null>,
	allowOperands: boolean | ((word: string) => boolean) = true,
): boolean {
	for (let index = 0; index < words.length; index++) {
		const word = words[index];
		if (flags.includes(word)) continue;
		if (!word.startsWith("-")) {
			if (
				!(typeof allowOperands === "function"
					? allowOperands(word)
					: allowOperands)
			)
				return false;
			continue;
		}
		const equalsIndex = word.indexOf("=");
		const option = equalsIndex < 0 ? word : word.slice(0, equalsIndex);
		if (!Object.hasOwn(valueOptions, option)) return false;
		const value =
			equalsIndex < 0 ? words[++index] : word.slice(equalsIndex + 1);
		const allowedValues = valueOptions[option];
		if (
			!value ||
			(allowedValues instanceof RegExp
				? !allowedValues.test(value)
				: allowedValues
					? !allowedValues.includes(value)
					: value.startsWith("-"))
		)
			return false;
	}
	return true;
}

// Accept quoted option values such as --style='{...}', but no shell expansions.
function literalLintWords(command: string): string[] | undefined {
	if (
		!shellWords(command).every((word) =>
			/^(?:[A-Za-z0-9_./,:@%+=-]|'[^'\\]*'|"[^"$`\\]*")+$/.test(word),
		)
	)
		return undefined;
	return evaluatedShellWords(command);
}

function isReadOnlyPlutilCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (!words || words.some((word) => word.startsWith("@"))) return false;
	const args = words.slice(1);
	const formats = ["xml1", "binary1", "json"];
	let requiresStdout = false;
	if (["-help", "-p", "-lint"].includes(args[0])) {
		args.shift();
	} else if (args[0] === "-type" || args[0] === "-extract") {
		const operation = args.shift();
		const keypath = args.shift();
		if (!keypath || keypath.startsWith("-")) return false;
		if (operation === "-extract") {
			const format = args.shift();
			if (!format || ![...formats, "raw"].includes(format)) return false;
			// Only raw extraction defaults to stdout. Other formats rewrite input.
			requiresStdout = format !== "raw";
		}
	} else if (args[0] === "-convert") {
		args.shift();
		if (![...formats, "swift", "objc"].includes(args.shift() ?? ""))
			return false;
		requiresStdout = true;
	}

	const endOfOptions = args.indexOf("--");
	const options = endOfOptions < 0 ? args : args.slice(0, endOfOptions);
	return (
		(!requiresStdout || options.includes("-o")) &&
		!options.some((word) => word.startsWith("-") && word.includes("=")) &&
		hasOnlyInspectionOptions(options, ["-", "-s", "-r", "-n"], {
			"-o": ["-"],
			"-expect": [
				"bool",
				"integer",
				"float",
				"string",
				"date",
				"data",
				"dictionary",
				"array",
			],
		})
	);
}

function isReadOnlyXmllintCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (
		!words ||
		words.some(
			(word) =>
				word.startsWith("@") ||
				word.includes("://") ||
				(word.startsWith("-") && word.includes("=")),
		)
	)
		return false;
	// libxml accepts both single- and double-dash spellings, without clusters.
	return hasOnlyInspectionOptions(
		words
			.slice(1)
			.map((word) =>
				word === "-o" ? "--output" : word.replace(/^-(?!-)(?=.)/, "--"),
			),
		[
			"-",
			"--help",
			"--version",
			"--noout",
			"--nonet",
			"--nocatalogs",
			"--format",
			"--recover",
			"--html",
			"--xmlout",
			"--htmlout",
			"--nowrap",
			"--nodefdtd",
			"--noblanks",
			"--nocdata",
			"--nsclean",
			"--dropdtd",
			"--noenc",
			"--nowarning",
			"--quiet",
			"--timing",
			"--debug",
		],
		{
			"--xpath": null,
			"--encode": null,
			"--pretty": ["0", "1", "2"],
			"--maxmem": /^\d+$/,
			"--output": ["-"],
		},
	);
}

function isReadOnlyActionlintCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (!words) return false;
	const flags = [
		"-h",
		"-help",
		"-version",
		"-color",
		"-no-color",
		"-oneline",
		"-debug",
		"-verbose",
	];
	const valueOptions = [
		"-config-file",
		"-format",
		"-ignore",
		"-stdin-filename",
	];
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (word === "--") return true;
		if (word === "-" || !word.startsWith("-")) continue;
		const [option, ...parts] = word.replace(/^--/, "-").split("=");
		if (flags.includes(option)) {
			if (parts.length && !["true", "false"].includes(parts.join("=")))
				return false;
			continue;
		}
		if (
			!valueOptions.includes(option) &&
			option !== "-shellcheck" &&
			option !== "-pyflakes"
		)
			return false;
		const value = parts.length ? parts.join("=") : words[++index];
		if (value === undefined) return false;
		// External linters may only use their default command or be disabled.
		if (
			["-shellcheck", "-pyflakes"].includes(option) &&
			value !== "" &&
			value !== option.slice(1)
		)
			return false;
	}
	return true;
}

function isReadOnlyShellcheckCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (!words || words.some((word) => word.startsWith("@"))) return false;
	const shortOptions: Record<string, string> = {
		a: "--check-sourced",
		x: "--external-sources",
		V: "--version",
		C: "--color",
		i: "--include",
		e: "--exclude",
		f: "--format",
		o: "--enable",
		P: "--source-path",
		s: "--shell",
		S: "--severity",
		W: "--wiki-link-count",
	};
	const args: string[] = [];
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (word === "--") break;
		if (!/^-[^-]/.test(word)) {
			args.push(word);
			continue;
		}
		for (let offset = 1; offset < word.length; offset++) {
			const letter = word[offset];
			const option = shortOptions[letter];
			if (!option) return false;
			args.push(option);
			if ("axV".includes(letter)) continue;
			const attached = word.slice(offset + 1);
			if (letter === "C") {
				if (attached) args[args.length - 1] = `${option}=${attached}`;
			} else {
				const value = attached || words[++index];
				if (value === undefined) return false;
				args.push(value);
			}
			break;
		}
	}
	return hasOnlyInspectionOptions(
		args,
		[
			"-",
			"--help",
			"--version",
			"--list-optional",
			"--norc",
			"--check-sourced",
			"--external-sources",
			"--color",
		],
		{
			"--color": ["auto", "always", "never"],
			"--include": /^(?:SC)?\d+(?:,(?:SC)?\d+)*$/,
			"--exclude": /^(?:SC)?\d+(?:,(?:SC)?\d+)*$/,
			"--extended-analysis": ["true", "false"],
			"--format": [
				"checkstyle",
				"diff",
				"gcc",
				"json",
				"json1",
				"quiet",
				"tty",
			],
			"--rcfile": null,
			"--enable": /^[a-z][a-z0-9-]*(?:,[a-z][a-z0-9-]*)*$/,
			"--source-path": null,
			"--shell": ["sh", "bash", "dash", "ksh", "busybox"],
			"--severity": ["error", "warning", "info", "style"],
			"--wiki-link-count": /^\d+$/,
		},
	);
}

function isReadOnlyClangFormatCommand(command: string): boolean {
	const words = literalLintWords(command);
	// LLVM expands response files before parsing options, even quoted values.
	if (!words || words.some((word) => word.startsWith("@"))) return false;
	return hasOnlyInspectionOptions(
		words.slice(1).map((word) => word.replace(/^--/, "-")),
		[
			"-",
			"-h",
			"-help",
			"-help-hidden",
			"-help-list",
			"-help-list-hidden",
			"-version",
			"-Werror",
			"-dry-run",
			"-n",
			"-dump-config",
			"-fail-on-incomplete-format",
			"-output-replacements-xml",
			"-sort-includes",
			"-verbose",
		],
		{
			"-Wno-error": ["unknown"],
			"-assume-filename": null,
			"-cursor": null,
			"-fallback-style": null,
			"-ferror-limit": null,
			"-files": null,
			"-length": null,
			"-lines": null,
			"-offset": null,
			"-qualifier-alignment": null,
			"-sort-includes": ["true", "false"],
			"-style": null,
		},
	);
}

function isReadOnlyCodesignCommand(words: string[]): boolean {
	const args = words.slice(1).flatMap((word) => {
		if (/^-[dvh]+$/.test(word))
			return [...word.slice(1)].map((flag) => `-${flag}`);
		if (word === "-r-") return ["-r", "-"];
		return [word];
	});
	if (args.length === 1 && args[0] === "--help") return true;
	return (
		args.some((word) =>
			[
				"-d",
				"-v",
				"-h",
				"--display",
				"--verify",
				"--hosting",
				"--validate-constraint",
			].includes(word),
		) &&
		hasOnlyInspectionOptions(
			args,
			[
				"-d",
				"-v",
				"-h",
				"--display",
				"--verify",
				"--hosting",
				"--validate-constraint",
				"--verbose",
				"--deep",
				"--strict",
				"--all-architectures",
				"--continue",
				"--xml",
				"--der",
			],
			{
				"--verbose": ["0", "1", "2", "3", "4", "5", "6"],
				"--strict": null,
				"-a": null,
				"--architecture": null,
				"--bundle-version": null,
				"-R": null,
				"--test-requirement": null,
				"-r": ["-"],
				"--requirements": ["-"],
				"--entitlements": ["-", ":-"],
				"--file-list": ["-"],
			},
		)
	);
}

function isReadOnlySecurityCommand(words: string[]): boolean {
	const args = words.slice(2);
	switch (words[1]) {
		case "help":
			return args.every((word) => /^[a-z][a-z-]*$/.test(word));
		case "list-keychains":
		case "default-keychain":
		case "login-keychain":
			return hasOnlyInspectionOptions(
				args,
				["-h"],
				{ "-d": ["user", "system", "common", "dynamic"] },
				false,
			);
		case "find-identity":
			return hasOnlyInspectionOptions(args, ["-h", "-v"], {
				"-p": null,
				"-s": null,
			});
		case "find-certificate":
			return hasOnlyInspectionOptions(args, ["-h", "-a", "-m", "-p", "-Z"], {
				"-c": null,
				"-e": null,
			});
		case "show-keychain-info":
			return hasOnlyInspectionOptions(args, [], {});
		case "dump-trust-settings":
			return hasOnlyInspectionOptions(args, ["-s", "-d", "-h"], {}, false);
		case "list-smartcards":
			return args.length === 0;
		case "error":
			return args.length > 0 && args.every((word) => /^-?\d+$/.test(word));
		default:
			return false;
	}
}

function isReadOnlyOpenSSLCommand(words: string[]): boolean {
	const args = words.slice(2);
	const digests = [
		"-md5",
		"-sha1",
		"-sha224",
		"-sha256",
		"-sha384",
		"-sha512",
		"-sha3-256",
		"-sha3-512",
	];
	if (words[1] === "help") return args.length === 0;
	if (
		["version", "x509", "dgst", "verify"].includes(words[1]) &&
		args.length === 1 &&
		args[0] === "-help"
	)
		return true;
	switch (words[1]) {
		case "version":
			return hasOnlyInspectionOptions(
				args,
				["-a", "-v", "-b", "-o", "-f", "-p", "-d", "-e", "-m", "-r"],
				{},
				false,
			);
		case "x509":
			return hasOnlyInspectionOptions(
				args,
				[
					"-noout",
					"-text",
					"-fingerprint",
					"-serial",
					"-subject",
					"-issuer",
					"-dates",
					"-startdate",
					"-enddate",
					"-email",
					"-hash",
					"-subject_hash",
					"-issuer_hash",
					"-pubkey",
					"-modulus",
					"-purpose",
					"-ocsp_uri",
					...digests,
				],
				{
					"-in": null,
					"-inform": ["PEM", "DER"],
					"-nameopt": null,
					"-certopt": null,
					"-ext": null,
					"-checkend": null,
					"-checkhost": null,
					"-checkemail": null,
					"-checkip": null,
				},
				false,
			);
		case "dgst":
			return hasOnlyInspectionOptions(
				args,
				["-list", "-c", "-r", "-hex", "-binary", ...digests],
				{ "-verify": null, "-signature": null, "-keyform": ["PEM", "DER"] },
			);
		case "verify":
			return hasOnlyInspectionOptions(
				args,
				[
					"-verbose",
					"-show_chain",
					"-no-CAfile",
					"-no-CApath",
					"-no-CAstore",
					"-x509_strict",
					"-crl_check",
					"-crl_check_all",
					"-check_ss_sig",
					"-trusted_first",
					"-partial_chain",
				],
				{
					"-CAfile": null,
					"-CApath": null,
					"-trusted": null,
					"-untrusted": null,
					"-CRLfile": null,
					"-purpose": null,
					"-verify_hostname": null,
					"-verify_email": null,
					"-verify_ip": null,
					"-verify_depth": null,
					"-auth_level": null,
					"-attime": null,
				},
			);
		default:
			return false;
	}
}

const BINARY_INSPECTION_TOOLS = new Set([
	"otool",
	"nm",
	"ar",
	"lipo",
	"dwarfdump",
	"size",
]);

function isReadOnlyBinaryCommand(command: string): boolean {
	const words = literalLintWords(command);
	// LLVM tools expand response files before option parsing, even when quoted.
	if (!words || words.some((word) => word.startsWith("@"))) return false;
	const [name, ...args] = words;
	if (!BINARY_INSPECTION_TOOLS.has(name)) return false;

	if (name === "ar") {
		const operation = args.shift() ?? "";
		if (!/^-?[tpv]+$/.test(operation)) return false;
		if ([...operation].filter((flag) => "tp".includes(flag)).length !== 1)
			return false;
		return (
			args.length > 0 &&
			args.every((arg) => !arg.startsWith("-") || /^-v+$/.test(arg))
		);
	}
	if (name === "lipo") {
		return (
			args.some((arg) =>
				["-info", "-archs", "-detailed_info", "-verify_arch"].includes(arg),
			) &&
			hasOnlyInspectionOptions(args, ["-info", "-archs", "-detailed_info"], {
				"-verify_arch": null,
				"-arch": null,
			})
		);
	}

	// Both tools accept a segment and section after -s, not one option value.
	if (name === "otool" || name === "nm") {
		for (let index = 0; index < args.length; index++) {
			if (args[index] !== "-s") continue;
			const section = args.slice(index + 1, index + 3);
			if (
				section.length !== 2 ||
				section.some((value) => !value || value.startsWith("-"))
			)
				return false;
			args.splice(index, 3);
			index--;
		}
	}
	if (name === "otool") {
		return hasOnlyInspectionOptions(
			args.flatMap((arg) =>
				arg !== "-arch" && /^-[fahlLDtdorSTMRIHGvVcXmqQjCPxB]+$/.test(arg)
					? [...arg.slice(1)].map((flag) => `-${flag}`)
					: [arg],
			),
			[..."fahlLDtdorSTMRIHGvVcXmqQjCPxB"]
				.map((flag) => `-${flag}`)
				.concat("--version"),
			{ "-arch": null, "-p": null, "-mcpu": null },
		);
	}
	if (name === "nm") {
		return hasOnlyInspectionOptions(
			args.flatMap((arg) =>
				/^-[AaBCDghjlmnopPrSUuVvWx]+$/.test(arg)
					? [...arg.slice(1)].map((flag) => `-${flag}`)
					: [arg],
			),
			[
				...[..."AaBCDghjlmnopPrSUuVvWx"].map((flag) => `-${flag}`),
				"--help",
				"--version",
				"--debug-syms",
				"--defined-only",
				"--demangle",
				"--dynamic",
				"--export-symbols",
				"--extern-only",
				"--line-numbers",
				"--no-demangle",
				"--no-llvm-bc",
				"--no-sort",
				"--no-weak",
				"--numeric-sort",
				"--portability",
				"--print-armap",
				"--print-file-name",
				"--print-size",
				"--quiet",
				"--reverse-sort",
				"--size-sort",
				"--special-syms",
				"--undefined-only",
				"--add-dyldinfo",
				"--add-inlinedinfo",
				"--dyldinfo-only",
				"--no-dyldinfo",
				"--no-rsrc",
			],
			{
				"--format": ["bsd", "posix", "sysv", "darwin", "just-symbols"],
				"-f": ["bsd", "posix", "sysv", "darwin", "just-symbols"],
				"--radix": ["o", "d", "x"],
				"-t": ["o", "d", "x"],
				"--arch": null,
				"-arch": null,
				"-X": ["32", "64", "32_64", "any"],
			},
		);
	}
	if (name === "size") {
		return hasOnlyInspectionOptions(
			args.flatMap((arg) =>
				/^-[mlx]+$/.test(arg)
					? [...arg.slice(1)].map((flag) => `-${flag}`)
					: [arg],
			),
			["-m", "-l", "-x"],
			{ "-arch": null },
		);
	}
	return hasOnlyInspectionOptions(
		args.flatMap((arg) =>
			/^-[aFcipuvx]+$/.test(arg)
				? [...arg.slice(1)].map((flag) => `-${flag}`)
				: [arg],
		),
		[
			...[..."aFcipuvx"].map((flag) => `-${flag}`),
			"--help",
			"--help-list",
			"--version",
			"--all",
			"--uuid",
			"--verify",
			"--quiet",
			"--color",
			"--diff",
			"--dwo",
			"--ignore-case",
			"--find-all-apple",
			"--regex",
			"--show-children",
			"--show-form",
			"--show-parents",
			"--show-section-sizes",
			"--show-sources",
			"--statistics",
			"--summarize-types",
			"--verbose",
			"--debug-info",
			"--debug-line",
			"--debug-frame",
			"--debug-loc",
			"--debug-loclists",
			"--debug-ranges",
			"--debug-rnglists",
			"--debug-types",
		],
		{
			"--arch": null,
			"--find": null,
			"-f": null,
			"--name": null,
			"-n": null,
			"--lookup": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-info": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-line": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-frame": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-loc": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-loclists": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-ranges": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-rnglists": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--debug-types": /^(?:0x[0-9a-fA-F]+|\d+)$/,
			"--recurse-depth": /^\d+$/,
			"-r": /^\d+$/,
			"--parent-recurse-depth": /^\d+$/,
			"--error-display": ["quiet", "summary", "details", "full"],
			"--filter-child-tag": null,
			"-t": null,
		},
	);
}

function xcrunInspectionToolIndex(words: string[]): number {
	if (words[0] !== "xcrun") return -1;
	let index = 1;
	while (words[index]?.startsWith("-")) {
		const option = words[index++];
		if (option === "--sdk" || option === "--toolchain") index++;
	}
	const tool = words[index];
	return BINARY_INSPECTION_TOOLS.has(tool) ||
		[
			"clang-format",
			"codesign",
			"devicectl",
			"plutil",
			"xcresulttool",
		].includes(tool)
		? index
		: -1;
}

function isReadOnlyXcrunInspectionCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalLintWords(command);
	if (!words) return false;
	const index = xcrunInspectionToolIndex(words);
	// Allow lookup in a standard SDK, but not a custom SDK or toolchain.
	if (
		index !== 1 &&
		!(
			index === 3 &&
			words[1] === "--sdk" &&
			/^(?:macosx|iphoneos|iphonesimulator|appletvos|appletvsimulator|watchos|watchsimulator|xros|xrsimulator|driverkit)(?:\d+(?:\.\d+)*)?$/.test(
				words[2],
			)
		)
	)
		return false;
	const wrappedCommand = shellWords(command).slice(index).join(" ");
	switch (words[index]) {
		case "clang-format":
			return isReadOnlyClangFormatCommand(wrappedCommand);
		case "codesign":
			return isReadOnlyDeveloperCommand(words.slice(index));
		case "devicectl":
			return isReadOnlyDevicectlCommand(words.slice(index + 1));
		case "plutil":
			return isReadOnlyPlutilCommand(wrappedCommand);
		case "xcresulttool":
			return isReadOnlyXcresulttoolCommand(words.slice(index + 1));
		default:
			return isReadOnlyBinaryCommand(wrappedCommand);
	}
}

function isReadOnlyDevicectlCommand(words: string[]): boolean {
	const [action, resource, ...options] = words;
	if (
		action !== "list" ||
		!["devices", "audioDevices", "plugins", "preferredDDI"].includes(
			resource,
		) ||
		options.some((word) => word.startsWith("@"))
	)
		return false;

	const stdout = ["-", "/dev/stdout", "/dev/fd/1"];
	const seconds = /^\d+(?:\.\d+)?$/;
	const flags = [
		"-v",
		"--verbose",
		"-q",
		"--quiet",
		"--omit-deprecated-fields-in-json",
	];
	const values: Parameters<typeof hasOnlyInspectionOptions>[2] = {
		"-t": seconds,
		"--timeout": seconds,
		"-j": stdout,
		"--json-output": stdout,
	};
	if (resource === "devices") {
		// Use plain-text search, not an arbitrary NSPredicate expression.
		flags.push("--hide-default-columns", "--hide-headers");
		Object.assign(values, {
			"-s": null,
			"--search": null,
			"--sort-by": null,
			"--columns": null,
		});
	} else if (resource === "preferredDDI") {
		values["--platform"] = null;
	}
	return hasOnlyInspectionOptions(options, flags, values, false);
}

function isReadOnlyXcresulttoolCommand(words: string[]): boolean {
	if (words.some((word) => word.startsWith("@"))) return false;
	const [action, resource, detail] = words;
	const help = ["-h", "--help", "--version"];
	if (words.length === 1 && help.includes(action)) return true;
	if (action === "help")
		return words.slice(1).every((word) => /^[A-Za-z][A-Za-z-]*$/.test(word));

	const schemaVersion = /^\d+\.\d+\.\d+$/;
	const schemaOptions = { "--schema-version": schemaVersion };
	const schemaFlags = [...help, "--schema", "--compact"];
	// Attachment extraction is an explicit exception to read-only defaults.
	if (action === "export" && resource === "attachments") {
		return hasOnlyInspectionOptions(
			words.slice(2),
			[...help, "--schema", "--only-failures"],
			{
				...schemaOptions,
				"--path": null,
				"--output-path": null,
				"--test-id": null,
				"--filter": null,
			},
			false,
		);
	}
	if (action === "get") {
		if (resource === "test-results") {
			const details = ["test-details", "activities", "metrics"].includes(
				detail,
			);
			if (!details && !["summary", "tests", "insights"].includes(detail))
				return false;
			return hasOnlyInspectionOptions(
				words.slice(3),
				schemaFlags,
				{
					...schemaOptions,
					"--path": null,
					...(details ? { "--test-id": null } : {}),
					// Explicit JSON selection is harmless even when unsupported by the tool.
					...(detail === "summary" ? { "--format": ["json"] } : {}),
				},
				false,
			);
		}
		if (["build-results", "content-availability", "log"].includes(resource)) {
			return hasOnlyInspectionOptions(
				words.slice(2),
				schemaFlags,
				{
					...schemaOptions,
					"--path": null,
					...(resource === "log"
						? { "--type": ["build", "action", "console"] }
						: {}),
				},
				false,
			);
		}
	}

	const legacyFlags = ["-h", "--help", "--legacy"];
	if (
		action === "graph" ||
		(action === "get" && (resource === "object" || resource?.startsWith("-")))
	) {
		return hasOnlyInspectionOptions(
			words.slice(resource === "object" ? 2 : 1),
			legacyFlags,
			{
				"--path": null,
				"--id": null,
				"--version": null,
				...(action === "get" ? { "--format": ["json", "raw"] } : {}),
			},
			false,
		);
	}
	if (action === "metadata" && resource === "get")
		return hasOnlyInspectionOptions(
			words.slice(2),
			help,
			{ "--path": null },
			false,
		);
	if (action === "formatDescription") {
		if (resource === "diff") {
			return hasOnlyInspectionOptions(words.slice(2), [...help, "--legacy"], {
				"--format": ["text", "markdown"],
			});
		}
		return hasOnlyInspectionOptions(
			words.slice(resource === "get" ? 2 : 1),
			[...legacyFlags, "--hash", "--include-event-stream-types"],
			{
				"--format": ["json", "text", "markdown", "typeHierarchy"],
				"--version": null,
			},
			false,
		);
	}
	if (action === "compare") {
		return hasOnlyInspectionOptions(
			words.slice(1),
			[
				...help,
				"--schema",
				"--summary",
				"--test-failures",
				"--tests",
				"--build-warnings",
				"--analyzer-issues",
			],
			{ ...schemaOptions, "--baseline-path": null },
		);
	}
	return false;
}

function isReadOnlyDeveloperCommand(words: string[]): boolean {
	if (words.some((word) => /[$`\\\\"'*?[\]{}~]/.test(word))) return false;
	if (words[0] === "codesign") return isReadOnlyCodesignCommand(words);
	if (words[0] === "security") return isReadOnlySecurityCommand(words);
	if (words[0] === "openssl") return isReadOnlyOpenSSLCommand(words);
	return false;
}

function isReadOnlyCliCommand(command: string): boolean {
	const words = evaluatedShellWords(command);
	return (
		isReadOnlyManCommand(words) ||
		isReadOnlyAppleDocsCommand(command) ||
		isReadOnlyResearchCliHelpCommand(words) ||
		isReadOnlyGhStackCommand(words) ||
		isReadOnlyPrFeedbackCommand(command) ||
		isReadOnlyGhKitRepoFileViewCommand(command) ||
		isReadOnlyGhHelpCommand(words) ||
		isReadOnlyGhRepoListCommand(command) ||
		isReadOnlyApiHelpCommand(words) ||
		isReadOnlySentryHelpCommand(words) ||
		isReadOnlyApiCommand(words) ||
		isReadOnlyDeveloperCommand(words) ||
		isReadOnlyBinaryCommand(command) ||
		isReadOnlyXcrunInspectionCommand(command)
	);
}

function isBlockedGhCommand(words: string[], command: string): boolean {
	if (isGhRepoListCommand(words)) return !isReadOnlyGhRepoListCommand(command);
	if (
		isReadOnlyGhHelpCommand(words) ||
		isReadOnlyApiHelpCommand(words) ||
		isReadOnlyGhStackCommand(words)
	)
		return false;
	if (["-h", "--help"].includes(words.at(-1) ?? "")) return true;
	const resource = words[1];
	if (resource === undefined || resource.startsWith("-")) return false;

	if (resource === "api") return !isReadOnlyApiCommand(words);
	if (resource === "stack") return !isReadOnlyGhStackCommand(words);

	const action = words[2];
	if (action === undefined || action.startsWith("-")) return false;
	return BLOCKED_GH_ACTIONS.has(action);
}

function isReadOnlySentryInspectionCommand(command: string): boolean {
	const words = literalInspectionWords(command);
	if (!words) return false;
	const flags = ["--json", "--help", "-h"];
	const valueOptions = { "--fields": null };
	if (words[1] === "info") {
		return hasOnlyInspectionOptions(
			words.slice(2),
			[
				...flags,
				"--config-status-json",
				"--no-config-status-json",
				"--no-defaults",
				"--no-no-defaults",
			],
			valueOptions,
			false,
		);
	}
	if (words[1] === "status") {
		return hasOnlyInspectionOptions(
			words.slice(words[2] === "show" ? 3 : 2),
			flags,
			{ ...valueOptions, "--url": null },
			false,
		);
	}
	if (words[1] === "dsn") {
		return hasOnlyInspectionOptions(
			words.slice(3),
			[...flags, "--fresh", "-f"],
			{
				...valueOptions,
				"--limit": null,
				"-n": null,
				"--cursor": null,
				"-c": null,
			},
		);
	}
	if (words[1] === "proguard") {
		return hasOnlyInspectionOptions(words.slice(3), flags, valueOptions);
	}
	return hasOnlyInspectionOptions(
		words.slice(3),
		[...flags, "bash", "zsh", "fish"],
		valueOptions,
		false,
	);
}

function isReadOnlySentryHelpCommand(words: string[]): boolean {
	if (words[0] !== "sentry" || !["-h", "--help"].includes(words.at(-1) ?? ""))
		return false;
	if (isReadOnlyApiHelpCommand(words)) return true;
	const commandWords = words.slice(1, -1);
	if (!commandWords.every((word) => /^[a-z][a-z-]*$/.test(word))) return false;
	// Limit help to command paths, never operands or commands passed to local/monitor run.
	return (
		commandWords.length <= 2 ||
		(commandWords.length === 3 &&
			commandWords[0] === "alert" &&
			["issues", "metrics"].includes(commandWords[1]))
	);
}

function isBlockedSentryCommand(words: string[], command: string): boolean {
	if (["-h", "--help"].includes(words.at(-1) ?? ""))
		return !isReadOnlySentryHelpCommand(words);
	if (words[1] === "cli" && words[2] === "import") {
		return !(
			words.length === 4 &&
			["-h", "--help", "-n", "--dry-run"].includes(words[3])
		);
	}
	if (
		["info", "status"].includes(words[1]) ||
		(words[1] === "dsn" && ["list", "ls"].includes(words[2])) ||
		(words[1] === "proguard" && words[2] === "uuid") ||
		(words[1] === "cli" && words[2] === "completion")
	) {
		return !isReadOnlySentryInspectionCommand(command);
	}
	if (words[1] === "api") {
		return !(isReadOnlyApiHelpCommand(words) || isReadOnlyApiCommand(words));
	}
	if (words[1] !== "auth") return false;
	if (words[2] === "token") return true;
	return (
		words[2] === "status" &&
		words.slice(3).some((word) => word.startsWith("--show-token"))
	);
}

function isAllowedGitWorkspaceCommand(command: string): boolean {
	const words = literalLintWords(command.replace(/\\\r?\n/g, ""));
	if (!words || words.some((word) => word.startsWith("@"))) return false;
	let index = 1;
	if (words[index] === "-C") {
		if (!words[index + 1] || words[index + 1].startsWith("-")) return false;
		index += 2;
	}
	if (words[0] !== "git") return false;
	const action = words[index++];
	const args = words.slice(index);
	if (action === "add") {
		const separator = args.indexOf("--");
		return hasOnlyInspectionOptions(
			separator < 0 ? args : args.slice(0, separator),
			[
				"-n",
				"--dry-run",
				"-v",
				"--verbose",
				"-u",
				"--update",
				"-N",
				"--intent-to-add",
				"-A",
				"--all",
				"--ignore-removal",
			],
			{},
		);
	}
	if (action === "switch") {
		return hasOnlyInspectionOptions(
			args,
			[
				"-",
				"-d",
				"--detach",
				"-q",
				"--quiet",
				"--no-guess",
				"--no-recurse-submodules",
				"--no-overwrite-ignore",
				"--progress",
				"--no-progress",
			],
			{ "-c": null, "--create": null },
			true,
		);
	}
	return false;
}

function isReadOnlyGitBranchCommand(args: string[]): boolean {
	if (args.some((word) => word.startsWith("@"))) return false;
	return hasOnlyInspectionOptions(
		args,
		[
			...args.filter((word) => /^-[arlvqi]+$/.test(word)),
			"--all",
			"--remotes",
			"--list",
			"--show-current",
			"--verbose",
			"--quiet",
			"--ignore-case",
			"--omit-empty",
			"--no-omit-empty",
			"--color",
			"--no-color",
			"--column",
			"--no-column",
			"--abbrev",
			"--no-abbrev",
		],
		{
			"--color": ["always", "auto", "never"],
			"--column": null,
			"--abbrev": /^\d+$/,
			"--contains": null,
			"--no-contains": null,
			"--merged": null,
			"--no-merged": null,
			"--points-at": null,
			"--sort": /^-?[^-].*$/,
			"--format": null,
		},
		args.some(
			(word) => word === "--list" || /^-[arlvqi]*l[arlvqi]*$/.test(word),
		),
	);
}

function isReadOnlyGitRemoteCommand(args: string[]): boolean {
	let index = 0;
	while (/^-v+$/.test(args[index] ?? "") || args[index] === "--verbose")
		index++;
	if (index === args.length) return true;
	return (
		args[index] === "show" &&
		!args.slice(index + 1).some((word) => word.startsWith("@")) &&
		hasOnlyInspectionOptions(args.slice(index + 1), ["-n"], {})
	);
}

function isReadOnlyGitTagCommand(args: string[]): boolean {
	if (args.some((word) => word.startsWith("@"))) return false;
	return hasOnlyInspectionOptions(
		args,
		[
			...args.filter((word) => /^-[li]+$/.test(word) || /^-n\d*$/.test(word)),
			"--list",
			"--ignore-case",
			"--omit-empty",
			"--no-omit-empty",
			"--column",
			"--no-column",
			"--color",
		],
		{
			"--color": ["always", "auto", "never"],
			"--column": null,
			"--contains": null,
			"--no-contains": null,
			"--merged": null,
			"--no-merged": null,
			"--points-at": null,
			"--sort": /^-?[^-].*$/,
			"--format": null,
		},
		args.some((word) => word === "--list" || /^-[li]*l[li]*$/.test(word)),
	);
}

function isReadOnlyGitConfigCommand(args: string[]): boolean {
	if (args.some((word) => word.startsWith("@"))) return false;
	return (
		args.some((word) => ["-l", "--list", "--get"].includes(word)) &&
		hasOnlyInspectionOptions(
			args,
			[
				"-l",
				"--list",
				"--get",
				"--global",
				"--system",
				"--local",
				"--worktree",
				"-z",
				"--null",
				"--name-only",
				"--show-origin",
				"--show-scope",
				"--includes",
				"--no-includes",
				"--fixed-value",
				"--bool",
				"--int",
				"--bool-or-int",
				"--bool-or-str",
				"--path",
				"--expiry-date",
			],
			{
				"-f": null,
				"--file": null,
				"--blob": null,
				"-t": [
					"bool",
					"int",
					"bool-or-int",
					"bool-or-str",
					"path",
					"expiry-date",
				],
				"--type": [
					"bool",
					"int",
					"bool-or-int",
					"bool-or-str",
					"path",
					"expiry-date",
				],
				"--default": null,
			},
			args.includes("--get"),
		)
	);
}

function isReadOnlyGitShortHelpCommand(words: string[]): boolean {
	// Unlike --help, -h prints usage without launching a configurable man viewer.
	return (
		words.length === 3 &&
		words[0] === "git" &&
		["branch", "remote", "tag", "config"].includes(words[1]) &&
		words[2] === "-h"
	);
}

const GIT_METADATA_INSPECTION_COMMANDS = new Set([
	"cat-file",
	"check-ref-format",
	"check-attr",
	"count-objects",
	"mv",
	"name-rev",
]);

function isReadOnlyGitMetadataCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalLintWords(command);
	if (words?.[0] !== "git" || words.some((word) => word.startsWith("@")))
		return false;
	const subcommandIndex = words[1] === "-C" ? 3 : 1;
	const subcommand = words[subcommandIndex];
	if (!GIT_METADATA_INSPECTION_COMMANDS.has(subcommand)) return false;
	const args = words.slice(subcommandIndex + 1);
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);

	switch (subcommand) {
		case "cat-file":
			return hasOnlyInspectionOptions(
				args.map((word) =>
					word.replace(/^(--batch(?:-check|-command)?)=.+$/, "$1"),
				),
				[
					"-e",
					"-p",
					"-t",
					"-s",
					"-Z",
					"--",
					"--use-mailmap",
					"--no-use-mailmap",
					"--mailmap",
					"--no-mailmap",
					"--batch",
					"--batch-check",
					"--batch-command",
					"--buffer",
					"--follow-symlinks",
				],
				{},
			);
		case "check-ref-format":
			return hasOnlyInspectionOptions(
				args,
				[
					"--branch",
					"--normalize",
					"--allow-onelevel",
					"--no-allow-onelevel",
					"--refspec-pattern",
				],
				{},
			);
		case "check-attr":
			return hasOnlyInspectionOptions(
				options,
				["-a", "--all", "--cached", "--stdin", "-z"],
				{
					"--source": null,
				},
			);
		case "count-objects":
			return args.every(
				(word) =>
					/^-[vH]+$/.test(word) ||
					["--verbose", "--human-readable"].includes(word),
			);
		case "mv": {
			const flags = options.filter((word) => word.startsWith("-"));
			return (
				flags.every(
					(word) =>
						word === "--dry-run" ||
						word === "--verbose" ||
						/^-[vnk]+$/.test(word),
				) && flags.some((word) => word === "--dry-run" || /^-[^-]*n/.test(word))
			);
		}
		case "name-rev":
			return hasOnlyInspectionOptions(
				options,
				[
					"--all",
					"--tags",
					"--name-only",
					"--annotate-stdin",
					"--no-undefined",
					"--always",
					"--no-refs",
					"--no-exclude",
				],
				{
					"--refs": null,
					"--exclude": null,
				},
			);
		default:
			return false;
	}
}

function isNonDestructiveGitFetchCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (words?.[0] !== "git" || words.some((word) => word.startsWith("@")))
		return false;
	const subcommandIndex = words[1] === "-C" ? 3 : 1;
	if (words[subcommandIndex] !== "fetch") return false;
	const args = words.slice(subcommandIndex + 1);
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);
	const multiple = options.reduce(
		(enabled, word) =>
			word === "--no-multiple"
				? false
				: ["--multiple", "-m"].includes(word) || enabled,
		false,
	);
	let operandCount = 0;
	const remote = (word: string) =>
		!word.includes("::") &&
		(/^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/.test(word) ||
			/^(?:https?|ssh|git|file):\/\/[^\s]+$/.test(word) ||
			(!word.includes("://") &&
				/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+$/.test(word)));
	const operand = (word: string) => {
		if (operandCount++ === 0 || multiple) return remote(word);
		// Never let a command-line refspec overwrite branches, tags, or stash.
		if (word === "tag") return false;
		return /^\+?[A-Za-z0-9_][A-Za-z0-9_./*-]*(?::(?:refs\/remotes\/[A-Za-z0-9_][A-Za-z0-9_./*-]*)?)?$/.test(
			word,
		);
	};
	const flags = [
		"-v",
		"-q",
		"-a",
		"-m",
		"-t",
		"-n",
		"-p",
		"-k",
		"-4",
		"-6",
		"--unshallow",
		"--refetch",
		"--ipv4",
		"--ipv6",
		"--recurse-submodules",
		...[
			"verbose",
			"quiet",
			"all",
			"append",
			"atomic",
			"multiple",
			"tags",
			"prefetch",
			"prune",
			"dry-run",
			"porcelain",
			"write-fetch-head",
			"keep",
			"progress",
			"update-shallow",
			"auto-maintenance",
			"auto-gc",
			"show-forced-updates",
			"write-commit-graph",
		].flatMap((flag) => [`--${flag}`, `--no-${flag}`]),
		"--no-recurse-submodules",
		"--no-prune-tags",
		"--no-force",
		"--no-update-head-ok",
		"--no-set-upstream",
	];
	const normalized = options.flatMap((word) => {
		if (/^-[vqantpk46]+$/.test(word))
			return [...word.slice(1)].map((flag) => `-${flag}`);
		if (/^-j\d+$/.test(word)) return ["-j", word.slice(2)];
		return [word];
	});
	return (
		hasOnlyInspectionOptions(
			normalized,
			flags,
			{
				"--depth": /^[1-9]\d*$/,
				"--deepen": /^\d+$/,
				"--jobs": /^\d+$/,
				"-j": /^\d+$/,
				"--shallow-since": null,
				"--shallow-exclude": null,
				"--recurse-submodules": ["yes", "on-demand", "no"],
			},
			operand,
		) &&
		(separator === -1 || args.slice(separator + 1).every(operand))
	);
}

function isReadOnlyGitInspectionCommand(command: string): boolean {
	const words = literalLintWords(command);
	if (words?.[0] !== "git") return false;
	if (isReadOnlyGitShortHelpCommand(words)) return true;
	const args = words.slice(2);
	if (words[1] === "remote") return isReadOnlyGitRemoteCommand(args);
	if (words[1] === "tag")
		return (
			isReadOnlyGitTagCommand(args) &&
			args.some((word) => word === "--list" || /^-[li]*l[li]*$/.test(word))
		);
	if (words[1] === "config") return isReadOnlyGitConfigCommand(args);
	if (words[1] !== "branch" || !isReadOnlyGitBranchCommand(args)) return false;
	return (
		args.some(
			(word) =>
				["--list", "--show-current"].includes(word) ||
				/^-[arlvqi]*l[arlvqi]*$/.test(word),
		) ||
		args.reduce(
			(count, word) =>
				count +
				(word === "--verbose"
					? 1
					: /^-[arlvqi]+$/.test(word)
						? [...word].filter((character) => character === "v").length
						: 0),
			0,
		) >= 2
	);
}

function hasShortOption(
	words: string[],
	options: string,
	valueOptions = "",
): boolean {
	for (let index = 0; index < words.length; index++) {
		const word = words[index];
		if (!/^-[^-]/.test(word)) continue;
		for (let offset = 1; offset < word.length; offset++) {
			const character = word[offset];
			if (options.includes(character)) return true;
			if (valueOptions.includes(character)) {
				// A value consumes the rest of the cluster (or the next argument).
				if (offset === word.length - 1) index++;
				break;
			}
		}
	}
	return false;
}

// A writable checkout makes the automatic sandbox allowance inappropriate
// for deletion tools and wrappers that can hide the actual command.
function requiresSandboxApproval(command: string): boolean {
	const [executable] = evaluatedShellWords(command);
	if (!executable) return true;
	const name = path.basename(executable).toLowerCase();
	return (
		BLOCKED_FIRST_WORDS.has(name) ||
		["unlink", "truncate", "env", "command", "exec", "sudo", "xargs"].includes(
			name,
		)
	);
}

function isBlockedCommand(command: string, cwd: string): boolean {
	const words = evaluatedShellWords(command);
	const name = words[0];
	if (name === "mkdir" || name === "mv")
		return !isWorkingDirectoryCommand(command, cwd);
	if (name === "mktemp") return !isTemporaryCreationCommand(command);
	if (name === undefined) return false;
	if (name === PR_FEEDBACK_SCRIPT) return !isReadOnlyPrFeedbackCommand(command);
	if (BLOCKED_FIRST_WORDS.has(name)) return true;
	if (BINARY_INSPECTION_TOOLS.has(name))
		return !isReadOnlyBinaryCommand(command);
	if (name === "xcrun" && xcrunInspectionToolIndex(words) !== -1)
		return !isReadOnlyXcrunInspectionCommand(command);
	if (name === "actionlint") return !isReadOnlyActionlintCommand(command);
	if (name === "clang-format") return !isReadOnlyClangFormatCommand(command);
	if (name === "shellcheck") return !isReadOnlyShellcheckCommand(command);
	if (name === "plutil") return !isReadOnlyPlutilCommand(command);
	if (name === "xmllint") return !isReadOnlyXmllintCommand(command);
	if (["codesign", "security", "openssl"].includes(name)) {
		return !isReadOnlyDeveloperCommand(words);
	}
	if (name === "apple-docs") return !isReadOnlyAppleDocsCommand(command);
	if (name === "gh" && words[1] === "kit") {
		return !(
			isReadOnlyResearchCliHelpCommand(words) ||
			isReadOnlyGhKitRepoFileViewCommand(command) ||
			RESEARCH_CLI_ALLOW_RULES.some((rule) => commandMatchesRule(command, rule))
		);
	}
	if (name === "man") return !isReadOnlyManCommand(words);
	if (name === "find") {
		return words
			.slice(1)
			.some((word) =>
				/^-delete$|^-exec(dir)?$|^-ok(dir)?$|^-fprint(0)?$|^-fprintf$|^-fls$/.test(
					word,
				),
			);
	}
	if (name === "sed") {
		const args = words.slice(1).filter((word) => word !== "-n");
		if (args[0] === "-E" || args[0] === "-r") args.shift();
		const script = args[0] ?? "";
		// Limit scripts to numeric prints or one slash-delimited substitution.
		// Only the optional global flag is allowed, never execution or writes.
		const isSafeScript =
			/^\d+(,\d+)?p(;\d+(,\d+)?p)*$/.test(script) ||
			(!/[\r\n]/.test(script) &&
				/^s\/(?:[^/\\]|\\.)*\/(?:[^/\\]|\\.)*\/g?$/.test(script));
		return !isSafeScript || args.slice(1).some((word) => word.startsWith("-"));
	}
	const args = words.slice(1);
	if (name === "rg") {
		return args.some((word) => /^(--pre|--hostname-bin)(=|$)/.test(word));
	}
	if (name === "tree" || name === "base64") {
		return (
			hasShortOption(args, "o") ||
			args.some((word) => /^(--output)(=|$)/.test(word))
		);
	}
	if (name === "uniq") {
		return args.filter((word) => !word.startsWith("-")).length > 1;
	}
	if (name === "date") {
		return args.some(
			(word) =>
				!/^(-[jnuR]|-I(?:date|hours|minutes|seconds|ns)?|\+.*)$/.test(word),
		);
	}
	if (name === "yq") {
		return (
			hasShortOption(args, "is", "opIf") ||
			args.some((word) =>
				/^(--inplace|--split-exp(?:-file)?|--security-enable-system-operator)(=|$)/.test(
					word,
				),
			)
		);
	}
	if (name === "sort") {
		return (
			hasShortOption(args, "oT") ||
			args.some((word) =>
				/^(--output|--compress-program|--temporary-directory)(=|$)/.test(word),
			)
		);
	}
	if (name === "git") {
		if (isReadOnlyGitShortHelpCommand(words)) return false;
		const subcommand = gitSubcommand(words);
		return (
			(subcommand !== undefined && BLOCKED_GIT_SUBCOMMANDS.has(subcommand)) ||
			((subcommand === "add" || subcommand === "switch") &&
				!isAllowedGitWorkspaceCommand(command)) ||
			(GIT_METADATA_INSPECTION_COMMANDS.has(subcommand ?? "") &&
				!isReadOnlyGitMetadataCommand(command)) ||
			(words[1] === "-C" &&
				GIT_DIRECTORY_INSPECTION_COMMANDS.has(subcommand ?? "") &&
				!isReadOnlyGitDirectoryCommand(command)) ||
			(subcommand === "fetch" && !isNonDestructiveGitFetchCommand(command)) ||
			(subcommand === "reflog" &&
				args.some((word) =>
					["expire", "delete", "drop", "write"].includes(word),
				)) ||
			(subcommand === "branch" &&
				!isReadOnlyGitBranchCommand(
					words.slice(words.indexOf(subcommand) + 1),
				)) ||
			(subcommand === "remote" &&
				!isReadOnlyGitRemoteCommand(
					words.slice(words.indexOf(subcommand) + 1),
				)) ||
			(subcommand === "config" &&
				!isReadOnlyGitConfigCommand(
					words.slice(words.indexOf(subcommand) + 1),
				)) ||
			(subcommand === "tag" &&
				!isReadOnlyGitTagCommand(words.slice(words.indexOf(subcommand) + 1))) ||
			args.some((word) =>
				/^(--output|--ext-diff|--textconv|--open-files-in-pager)(=|$)/.test(
					word,
				),
			) ||
			(subcommand === "grep" && args.includes("-O"))
		);
	}
	if (name === "gh") return isBlockedGhCommand(words, command);
	if (name === "sentry") return isBlockedSentryCommand(words, command);
	return false;
}

// Match device-dependent operations by word position. A glob for the device
// could also consume a mutating operation and mistake its argument for a query.
function isReadOnlySimctlCommand(command: string): boolean {
	const words = shellWords(command).map((word) =>
		word.replace(/^("|')|("|')$/g, ""),
	);
	if (words[0] !== "xcrun" || words[1] !== "simctl") return false;

	switch (words[2]) {
		case "io":
			return (
				(words.length === 5 && ["enumerate", "poll"].includes(words[4])) ||
				(words.length === 6 &&
					words[4] === "enumerate" &&
					words[5] === "--poll")
			);
		case "location":
			return words.length === 5 && words[4] === "list";
		case "ui":
			return (
				words.length === 5 &&
				["appearance", "increase_contrast", "content_size"].includes(words[4])
			);
		case "runtime": {
			const listIndex = words[3] === "match" ? 4 : 3;
			return (
				words[listIndex] === "list" &&
				words
					.slice(listIndex + 1)
					.every((word) => ["-v", "-j", "--json"].includes(word))
			);
		}
		default:
			return false;
	}
}

const GIT_DIRECTORY_INSPECTION_COMMANDS = new Set([
	"show",
	"rev-parse",
	"ls-files",
	"describe",
]);

// Match the directory as one word so it cannot consume another subcommand.
function isReadOnlyGitDirectoryCommand(command: string): boolean {
	const words = shellWords(command);
	if (words[0] !== "git" || words[1] !== "-C") return false;
	if (["diff", "log", "status"].includes(words[3]))
		return !words.slice(0, 4).some((word) => word.includes("\\"));
	if (
		!GIT_DIRECTORY_INSPECTION_COMMANDS.has(words[3]) ||
		/[^\S \t]/.test(command)
	)
		return false;

	const literal = literalLintWords(command);
	if (!literal || literal.some((word) => word.startsWith("@"))) return false;
	const args = literal.slice(4);
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);
	switch (words[3]) {
		case "show": {
			const formats = [
				"--oneline",
				"--format=medium",
				"--format=short",
				"--format=full",
				"--format=fuller",
				"--format=raw",
			];
			// Git config can enable text converters, signature verification, or a
			// custom pretty format that verifies signatures even without that flag.
			return (
				options.includes("--no-textconv") &&
				options.includes("--no-show-signature") &&
				options.some((word) => formats.includes(word)) &&
				hasOnlyInspectionOptions(
					options,
					[
						...formats,
						"--no-textconv",
						"--no-show-signature",
						"--no-ext-diff",
						"-s",
						"--no-patch",
						"-p",
						"--patch",
						"--stat",
						"--name-only",
						"--name-status",
					],
					{},
				)
			);
		}
		case "rev-parse":
			return hasOnlyInspectionOptions(
				options,
				[
					"-q",
					"--quiet",
					"--verify",
					"--short",
					"--abbrev-ref",
					"--symbolic",
					"--symbolic-full-name",
					"--show-toplevel",
					"--show-prefix",
					"--show-superproject-working-tree",
					"--git-dir",
					"--absolute-git-dir",
					"--is-inside-work-tree",
					"--is-inside-git-dir",
					"--is-bare-repository",
					"--end-of-options",
				],
				{
					"--short": /^\d+$/,
					"--abbrev-ref": ["strict", "loose"],
					"--path-format": ["absolute", "relative"],
					"--git-path": null,
				},
			);
		case "ls-files":
			return hasOnlyInspectionOptions(
				options,
				[
					"-c",
					"--cached",
					"-d",
					"--deleted",
					"-m",
					"--modified",
					"-o",
					"--others",
					"-i",
					"--ignored",
					"-s",
					"--stage",
					"-u",
					"--unmerged",
					"-z",
					"--exclude-standard",
					"--full-name",
					"--error-unmatch",
				],
				{
					"--exclude": null,
					"--format": null,
				},
			);
		case "describe":
			return hasOnlyInspectionOptions(
				options,
				[
					"--all",
					"--tags",
					"--contains",
					"--always",
					"--long",
					"--first-parent",
					"--exact-match",
				],
				{
					"--abbrev": /^\d+$/,
					"--candidates": /^\d+$/,
					"--match": null,
					"--exclude": null,
				},
			);
		default:
			return false;
	}
}

// Accept literal arguments only, without interpreting expansions or concatenated
// quoting. Quoted pgrep patterns may contain regular-expression metacharacters.
function literalInspectionWords(command: string): string[] | undefined {
	const words = shellWords(command);
	if (
		!words.every((word) =>
			/^(?:[A-Za-z0-9_./,:@%+=-]+|'[^'\\]*'|"[^"$`\\]*")$/.test(word),
		)
	)
		return undefined;
	return words.map((word) =>
		word.startsWith("'") || word.startsWith('"') ? word.slice(1, -1) : word,
	);
}

export function literalSimpleCommandWords(
	command: string,
): string[] | undefined {
	if (command.length > 8192 || /[^\S \t]/.test(command)) return undefined;
	if (splitShellCommands(command)?.length !== 1) return undefined;
	return literalLintWords(command);
}

function isReadOnlyProcessOrManualCommand(command: string): boolean {
	const words = literalInspectionWords(command);
	if (!words) return false;

	if (words[0] === "man") return isReadOnlyManCommand(words);

	if (words[0] !== "pgrep") return false;
	let index = 1;
	let endOfOptions = false;
	for (; index < words.length; index++) {
		const word = words[index];
		if (word === "--") {
			endOfOptions = true;
			index++;
			break;
		}
		if (!word.startsWith("-")) break;
		if (/^-[afilnoqvx]+$/.test(word)) continue;
		if (
			/^-[GPUgpu]$/.test(word) &&
			/^\d+(,\d+)*$/.test(words[index + 1] ?? "")
		) {
			index++;
			continue;
		}
		return false;
	}
	return (
		index < words.length &&
		words
			.slice(index)
			.every(
				(word) => word.length > 0 && (endOfOptions || !word.startsWith("-")),
			)
	);
}

// Mixed-purpose utilities need argument checks rather than prefix rules.
function isReadOnlyMacOSCommand(command: string): boolean {
	const words = shellWords(command).map((word) =>
		word.replace(/^("|')|("|')$/g, ""),
	);
	if (words.some((word) => /[$`\\\\"'*?[\]{}~]/.test(word))) return false;
	const [name, operation, ...arguments_] = words;

	if (name === "lipo") {
		if (!["-info", "-archs", "-detailed_info"].includes(operation))
			return false;
		return (
			arguments_.length > 0 &&
			arguments_.every((word) => word.length > 0 && !word.startsWith("-"))
		);
	}

	if (name !== "ps") return false;
	for (let index = 1; index < words.length; index++) {
		const word = words[index];
		if (word === "-p") {
			if (!/^\d+(,\d+)*$/.test(words[++index] ?? "")) return false;
		} else if (/^-[AaCcdefhjlMmrSTvwXx]*[oO]/.test(word)) {
			const attachedFields = word.replace(/^-[AaCcdefhjlMmrSTvwXx]*[oO]/, "");
			const fields = (attachedFields || words[++index] || "").split(",");
			if (
				!fields.every((field) =>
					[
						"pid",
						"ppid",
						"pgid",
						"uid",
						"user",
						"comm",
						"command",
						"args",
						"%cpu",
						"pcpu",
						"%mem",
						"stat",
						"state",
						"lstart",
						"etime",
						"time",
						"tty",
					].includes(field),
				)
			)
				return false;
		} else if (
			!/^-[AaCcdefhjlMmrSTvwXx]+$/.test(word) &&
			!/^[acflmrSuvwx]+$/.test(word)
		) {
			return false;
		}
	}
	return true;
}

function isTemporaryCreationCommand(command: string): boolean {
	if (/[^\S \t]/.test(command)) return false;
	const words = literalInspectionWords(command);
	if (words?.[0] !== "mktemp") return false;
	let index = 1;
	if (words[index] === "-d" || words[index] === "--directory") index++;
	if (words[index] === "--") index++;
	const template = words[index];
	// Restrict creation to /tmp itself so no subdirectory can redirect it.
	return (
		words.length === index + 1 &&
		/^\/tmp\/[A-Za-z0-9._-]+$/.test(template) &&
		template.endsWith("XXXXXX")
	);
}

function isWorkingDirectoryCommand(command: string, cwd: string): boolean {
	const words = literalInspectionWords(command);
	if (!words || !["mkdir", "mv"].includes(words[0])) return false;
	const moving = words[0] === "mv";
	const operands: string[] = [];
	let endOfOptions = false;
	for (const word of words.slice(1)) {
		if (!endOfOptions && word === "--") {
			endOfOptions = true;
		} else if (!endOfOptions && word.startsWith("-")) {
			if (!(moving ? /^-[finhv]+$/ : /^-[pv]+$/).test(word)) return false;
		} else {
			operands.push(word);
		}
	}
	if (operands.length < (moving ? 2 : 1)) return false;
	const safePath = (filePath: string, allowRoot: boolean) =>
		filePath.length > 0 &&
		!filePath.split(path.sep).includes("..") &&
		(isPathInsideProject(filePath, cwd) ||
			(allowRoot && path.resolve(cwd, filePath) === path.resolve(cwd))) &&
		!hasSymlinkComponent(filePath, cwd);
	if (
		!operands.every((operand, index) =>
			safePath(operand, !moving || index === operands.length - 1),
		)
	)
		return false;
	if (moving) {
		const target = operands[operands.length - 1];
		try {
			if (fs.statSync(path.resolve(cwd, target)).isDirectory()) {
				return operands
					.slice(0, -1)
					.every((source) =>
						safePath(path.join(target, path.basename(source)), false),
					);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
	}
	return true;
}

function isAllowedSimpleCommand(
	command: string,
	rules: string[],
	cwd: string,
	sessionRules: ReadonlySet<string>,
): boolean {
	const parsed = parsedSimpleShellCommand(command, cwd);
	return (
		parsed !== undefined &&
		!isBlockedCommand(parsed.command, cwd) &&
		(isWorkingDirectoryCommand(parsed.command, cwd) ||
			isTemporaryCreationCommand(parsed.command) ||
			isReadOnlyProcessOrManualCommand(parsed.command) ||
			isReadOnlyMacOSCommand(parsed.command) ||
			isReadOnlyCliCommand(parsed.command) ||
			isReadOnlySimctlCommand(parsed.command) ||
			isReadOnlyGitDirectoryCommand(parsed.command) ||
			isReadOnlyGitMetadataCommand(parsed.command) ||
			isReadOnlyGitInspectionCommand(parsed.command) ||
			isNonDestructiveGitFetchCommand(parsed.command) ||
			isAllowedGitWorkspaceCommand(parsed.command) ||
			[...rules, ...sessionRules].some((rule) =>
				commandMatchesRule(parsed.command, rule),
			))
	);
}

function shellWords(command: string): string[] {
	return command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

// Only use after syntax validation: evaluate quoting and line continuations,
// not expansions, so command classification matches the shell's argument values.
function evaluatedShellWords(command: string): string[] {
	const words: string[] = [];
	let quote: "'" | '"' | undefined;
	let word: string | undefined;
	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		if (quote === "'") {
			if (character === "'") quote = undefined;
			else word += character;
		} else if (character === "\\" && command[index + 1] === "\n") {
			index++;
		} else if (quote === '"') {
			if (character === '"') quote = undefined;
			else word += character;
		} else if (character === "'" || character === '"') {
			quote = character;
			word ??= "";
		} else if (/\s/.test(character)) {
			if (word !== undefined) words.push(word);
			word = undefined;
		} else {
			word = (word ?? "") + character;
		}
	}
	if (word !== undefined) words.push(word);
	return words;
}

function commandMatchesEvaluatedRule(command: string, rule: string): boolean {
	const isPrefix = rule.endsWith(":*") || rule.endsWith(" *");
	const ruleCommand = isPrefix ? rule.slice(0, -2) : rule;
	if (splitShellCommands(ruleCommand)?.length !== 1) return false;

	// Serialize each argument so quoted spaces, empty arguments, and literal
	// quotes cannot be confused with different argument boundaries or values.
	const serializeWords = (value: string) =>
		evaluatedShellWords(value)
			.map((word) => JSON.stringify(word))
			.join(" ");
	return commandMatchesRule(
		serializeWords(command),
		serializeWords(ruleCommand) + (isPrefix ? ":*" : ""),
	);
}

function suggestedRule(command: string): string {
	const words = shellWords(command);
	if (words.length >= 3) return `${words.slice(0, 3).join(" ")} *`;
	if (words.length >= 2) return `${words.slice(0, 2).join(" ")} *`;
	return command;
}

// Run only in the interruptible worker. All shell parsing and rule matching
// stays behind this boundary, including the work used to prepare approval UI.
export function prefixDecision(
	rules: BashPermissionRequest["executionRules"],
	words: string[],
) {
	let decision: "allow" | "prompt" | undefined;
	for (const rule of rules ?? []) {
		if (!rule.prefix.every((token, i) => token === words[i])) continue;
		if (rule.decision === "forbidden") return "forbidden";
		if (!decision || rule.decision === "prompt") decision = rule.decision;
	}
	return decision;
}

export function evaluateBashPermissions({
	command,
	cwd,
	allowRules,
	denyRules,
	sessionRules,
	sandbox,
	executionRules,
}: BashPermissionRequest): BashPermissionResult {
	let commands = splitShellCommands(command);
	const denyCandidates = commands?.length ? commands : [command];
	// Directory changes and earlier moves can invalidate later path checks.
	// Keep these compounds behind one approval, without weakening deny rules.
	const names = commands?.map((candidate) => evaluatedShellWords(candidate)[0]);
	if (
		names?.some(
			(name, index) =>
				["mkdir", "mv"].includes(name) &&
				names
					.slice(0, index)
					.some((previous) => ["cd", "pushd", "popd", "mv"].includes(previous)),
		)
	)
		commands = undefined;
	const commandCandidates = commands?.length ? commands : [command];
	const deniedRule = denyRules.find((rule) =>
		denyCandidates.some((candidate) => {
			const executableCommand = parseOutputRedirections(candidate)?.command;
			return (
				commandMatchesRule(candidate, rule) ||
				(executableCommand !== undefined &&
					(commandMatchesRule(executableCommand, rule) ||
						(names !== undefined &&
							commandMatchesEvaluatedRule(executableCommand, rule))))
			);
		}),
	);
	if (deniedRule) return { deniedRule, commands: [] };
	const decisions = new Map<string, ReturnType<typeof prefixDecision>>();
	if (sandbox && executionRules?.length) {
		for (const candidate of denyCandidates) {
			const words = evaluatedShellWords(
				parseOutputRedirections(candidate)?.command ?? candidate,
			);
			const decision = prefixDecision(executionRules, words);
			if (decision === "forbidden")
				return { deniedRule: "forbidden by execution policy", commands: [] };
			decisions.set(candidate, decision);
		}
	}
	return {
		commands: commandCandidates.map((candidate) => {
			const decision = decisions.get(candidate);
			const needsApproval =
				decision === "prompt" ||
				(sandbox &&
					commands !== undefined &&
					requiresSandboxApproval(
						parseOutputRedirections(candidate)?.command ?? candidate,
					));
			const allowed =
				!needsApproval &&
				commands !== undefined &&
				isAllowedSimpleCommand(
					candidate,
					allowRules,
					cwd,
					new Set(sessionRules),
				);
			if (allowed) {
				return {
					command: candidate,
					allowed,
					sessionApprovable: false,
					defaultRule: "",
				};
			}
			const parsed = parsedSimpleShellCommand(candidate, cwd);
			const eligible =
				!needsApproval &&
				parsed !== undefined &&
				!isBlockedCommand(parsed.command, cwd);
			return {
				command: candidate,
				allowed:
					decision === "allow" &&
					eligible &&
					commands !== undefined &&
					literalSimpleCommandWords(candidate) !== undefined,
				parsedCommand: parsed?.command,
				sessionApprovable: eligible,
				defaultRule: suggestedRule(parsed?.command ?? candidate),
			};
		}),
	};
}
