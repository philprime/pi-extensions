import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	type BashOperations,
	createLocalBashOperations,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { executionPolicy } from "./lib/execution-policy.ts";
import {
	gitInspection,
	gitInspectionPaths,
	resolveGitCheckout,
} from "./project-sandbox-git.ts";

const seatbelt = "/usr/bin/sandbox-exec";
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const stateKey = Symbol.for("@philprime/pi-extensions/project-sandbox-scratch");
// Keep the Pi file tools and Seatbelt on the same path policy. These are
// literal path components or sequences, not patterns supplied by the checkout.
const protectedPaths = [
	".git",
	".pi",
	".npmrc",
	".netrc",
	".git-credentials",
	"opt/homebrew/etc",
	"opt/homebrew/var",
	"usr/local/etc",
	"usr/local/var",
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".docker/config.json",
	".config/gcloud",
	".config/gh",
	".config/glab-cli",
	".config/git/credentials",
	".config/op",
	".cargo/credentials",
	".cargo/credentials.toml",
	".pypirc",
	".authinfo",
	".password-store",
	".local/share/keyrings",
	".bash_history",
	".zsh_history",
	"Library/Keychains",
	"Library/Safari",
	"Library/Cookies",
	"Library/Containers/com.apple.Safari",
	"Library/Group Containers/group.com.apple.Safari",
	...[
		"Google/Chrome",
		"Chromium",
		"Firefox",
		"BraveSoftware",
		"Microsoft Edge",
		"Arc",
		"Vivaldi",
		"Opera Software",
	].map((name) => "Library/Application Support/" + name),
	".mozilla",
	".config/google-chrome",
	".config/chromium",
];
// Seatbelt regexes lack inline case flags. Expand ASCII letters once for both engines.
const protectedPatterns = [
	...protectedPaths.map((name) => name.replaceAll(".", "[.]")),
	"[.]env([.][^/]*)?",
].map(
	(pattern) =>
		"/" +
		pattern.replace(
			/[a-z]/gi,
			(letter) => "[" + letter.toLowerCase() + letter.toUpperCase() + "]",
		) +
		"(/|$)",
);
const protectedPath = new RegExp(protectedPatterns.join("|"));

export function projectSandboxEnabled(): boolean {
	return process.platform === "darwin";
}

function within(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(`${root}/`);
}

export function sandboxCheckout(cwd: string): string {
	return validatedCheckout(cwd).root;
}

function validatedCheckout(cwd: string) {
	if (process.platform !== "darwin")
		throw new Error("Project sandbox requires macOS Seatbelt.");
	try {
		fs.accessSync(seatbelt, fs.constants.X_OK);
	} catch {
		throw new Error(
			"Project sandbox could not find executable macOS Seatbelt.",
		);
	}
	try {
		const checkout = resolveGitCheckout(projectGit(), cwd);
		if (
			checkout.root === "/" ||
			protectedPath.test(checkout.root) ||
			within(checkout.root, fs.realpathSync(os.homedir()))
		)
			throw new Error("Refusing an overly broad checkout");
		return checkout;
	} catch {
		throw new Error(
			"Project sandbox requires a Git checkout beneath a dedicated project directory.",
		);
	}
}

function scratchFor(root: string): string {
	const state = globalThis as typeof globalThis & {
		[stateKey]?: Map<string, string>;
	};
	if (!state[stateKey]) {
		const paths = new Map<string, string>();
		state[stateKey] = paths;
		process.once("exit", () => {
			for (const scratch of paths.values()) {
				try {
					fs.rmSync(scratch, { recursive: true, force: true });
				} catch {
					// A failed cleanup must not prevent Pi from shutting down.
				}
			}
		});
	}
	const paths = state[stateKey];
	const existing = paths.get(root);
	if (existing) return existing;
	const scratch = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-project-sandbox-")),
	);
	paths.set(root, scratch);
	return scratch;
}

const subpath = (directory: string) => `(subpath ${JSON.stringify(directory)})`;
const literal = (file: string) => `(literal ${JSON.stringify(file)})`;

let detectedDeveloper: string | null | undefined;
function developerDirectory(): string | undefined {
	if (detectedDeveloper !== undefined) return detectedDeveloper ?? undefined;
	try {
		detectedDeveloper = fs.realpathSync(
			execFileSync("/usr/bin/xcode-select", ["-p"], {
				encoding: "utf8",
				env: { PATH: systemPath },
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2_000,
			}).trim(),
		);
	} catch {
		detectedDeveloper = null;
	}
	return detectedDeveloper ?? undefined;
}

function executablePath(candidate: string): string | undefined {
	try {
		fs.accessSync(candidate, fs.constants.X_OK);
		return fs.realpathSync(candidate);
	} catch {
		return undefined;
	}
}

function projectGit(): string {
	const developer = developerDirectory();
	return (
		(developer && executablePath(path.join(developer, "usr/bin/git"))) ||
		"/usr/bin/git"
	);
}

// Treat the local origin only as a selector, never as authorization. The
// resulting owner/name must still pass the personal policy or an explicit prompt.
export function githubOrigin(cwd: string): string | undefined {
	try {
		const url = execFileSync(
			projectGit(),
			["config", "--local", "--no-includes", "--get", "remote.origin.url"],
			{
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 2000,
				env: {
					PATH: systemPath,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			},
		).trim();
		return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(
			url,
		)?.[1];
	} catch {
		return;
	}
}

function configuredToolchains(): string[] {
	const setting = process.env.PI_PROJECT_SANDBOX_TOOLCHAINS;
	if (!setting) return [];
	return setting.split(path.delimiter).map((entry) => {
		if (!path.isAbsolute(entry))
			throw new Error(
				"Project sandbox toolchains must be absolute installation directories.",
			);
		const root = fs.realpathSync(entry);
		if (
			root === "/" ||
			within(root, fs.realpathSync(os.homedir())) ||
			!fs.statSync(path.join(root, "bin")).isDirectory()
		)
			throw new Error(
				`Not a dedicated project sandbox toolchain with a bin directory: ${entry}`,
			);
		return root;
	});
}

function directoryIdentity(directory: string) {
	const stat = fs.statSync(directory, { bigint: true });
	if (!stat.isDirectory()) throw new Error("Expected a directory.");
	return { directory, device: stat.dev, inode: stat.ino };
}

// Snapshot the destination before prompting, then compare again at launch.
// A path alone would let a replacement directory inherit the user's consent.
export function outputScope(command: string, cwd: string, requested: string) {
	if (executionPolicy().profile === "read-only")
		throw new Error("Output grants disabled by read-only profile.");
	const root = sandboxCheckout(cwd);
	if (!path.isAbsolute(requested) || protectedPath.test(requested))
		throw new Error("Specify an absolute, unprotected output directory.");
	const directory = fs.realpathSync(requested);
	if (
		within(root, directory) ||
		within(directory, root) ||
		within(directory, fs.realpathSync(os.homedir())) ||
		protectedPath.test(directory) ||
		within(path.resolve(getAgentDir()), directory) ||
		fs.readdirSync(directory).length !== 0
	)
		throw new Error(
			"Additional writes require an empty, unprotected directory outside the checkout.",
		);
	if (gitInspection(command, cwd))
		throw new Error("Git inspection is read-only.");
	return {
		command,
		requested,
		output: directoryIdentity(directory),
		...checkoutIdentity(cwd, root),
	};
}

export function checkoutIdentity(cwd: string, root = sandboxCheckout(cwd)) {
	const head = execFileSync(
		projectGit(),
		["rev-parse", "--revs-only", "HEAD"],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 2000,
			env: {
				PATH: systemPath,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_NO_LAZY_FETCH: "1",
			},
			stdio: ["ignore", "pipe", "ignore"],
		},
	).trim();
	return {
		head,
		checkout: directoryIdentity(root),
		working: directoryIdentity(fs.realpathSync(cwd)),
	};
}

type OutputScope = ReturnType<typeof outputScope>;

export function sandboxLaunch(
	command: string,
	cwd: string,
	expectedRoot?: string,
	grant?: OutputScope,
) {
	const checkout = validatedCheckout(cwd);
	const { root } = checkout;
	if (expectedRoot !== undefined && root !== expectedRoot)
		throw new Error(
			"Project sandbox checkout changed since the background job was created.",
		);
	if (
		grant &&
		!isDeepStrictEqual(grant, outputScope(command, cwd, grant.requested))
	)
		throw new Error(
			"Command, checkout or output directory changed during approval.",
		);
	const readOnly = executionPolicy().profile === "read-only";
	const scratch = scratchFor(root);
	const inspection = gitInspection(command, cwd);
	const git = projectGit();
	const gitCheckout =
		inspection && inspection.cwd !== cwd
			? validatedCheckout(inspection.cwd)
			: checkout;
	if (gitCheckout.root !== root)
		throw new Error(
			"Project sandbox Git inspection is limited to the current checkout.",
		);
	const metadata = inspection ? gitInspectionPaths(gitCheckout) : undefined;
	const rg = path.join(getAgentDir(), "bin", "rg");
	const rgBinary = executablePath(rg);
	const nodeBin = path.dirname(fs.realpathSync(process.execPath));
	const toolchains = configuredToolchains();
	const developer = developerDirectory();
	const searchPath = (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter((entry) => path.isAbsolute(entry));
	const profile = [
		"(version 1)",
		"(allow default)",
		"(deny network*)",
		"(deny mach-lookup)",
		"(deny process-info* (require-not (target self)))",
		"(deny signal)",
		"(deny file-write*)",
		// Inspections with Git metadata access remain read-only in the checkout.
		`(allow file-write* ${inspection || readOnly ? "" : subpath(root)} ${subpath(scratch)} ${literal("/dev/null")})`,
		...(grant
			? [
					`(allow file-write* ${subpath(grant.output.directory)})`,
					`(deny file-write* ${literal(grant.output.directory)})`,
				]
			: []),
		...protectedPatterns.map(
			(pattern) => `(deny file-read* file-write* (regex #"${pattern}"))`,
		),
		`(deny file-read* file-write* ${subpath(path.resolve(getAgentDir()))})`,
		...(rgBinary
			? [`(allow file-read* ${literal(rg)} ${literal(rgBinary)})`]
			: []),
		...(metadata
			? [
					...(gitCheckout.directory !== gitCheckout.common
						? [
								`(allow file-read-metadata ${literal(path.dirname(gitCheckout.directory))})`,
							]
						: []),
					`(allow file-read* ${metadata.files.map(literal).join(" ")} ${metadata.directories.map(subpath).join(" ")})`,
					// Git config and attributes may name helpers. No other executable
					// gets to run with the Git metadata grant.
					`(deny process-exec* (require-not ${literal(git)}))`,
				]
			: []),
	].join("\n");
	return {
		file: seatbelt,
		args: [
			"-p",
			profile,
			...(inspection
				? [
						git,
						// With explicit repository paths, failed discovery cannot fall
						// back to a standalone filesystem diff.
						...(inspection.diff
							? [`--git-dir=${gitCheckout.directory}`, `--work-tree=${root}`]
							: []),
						...inspection.args,
					]
				: ["/bin/bash", "--noprofile", "--norc", "-c", command]),
		],
		cwd: fs.realpathSync(inspection?.cwd ?? cwd),
		env: {
			PATH: [
				...toolchains.map((directory) => path.join(directory, "bin")),
				...searchPath,
				nodeBin,
				...(rgBinary ? [path.dirname(rg)] : []),
				...(developer ? [path.join(developer, "usr/bin")] : []),
				systemPath,
			].join(":"),
			HOME: scratch,
			TMPDIR: `${scratch}/`,
			PI_SANDBOX_SCRATCH: scratch,
			CLANG_MODULE_CACHE_PATH: path.join(scratch, "clang-cache"),
			...(inspection
				? {
						GIT_OPTIONAL_LOCKS: "0",
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_NO_LAZY_FETCH: "1",
					}
				: {}),
			...(developer ? { DEVELOPER_DIR: developer } : {}),
		},
	};
}

const shellArgument = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

export function createSandboxBashOperations(
	grant?: OutputScope,
): BashOperations {
	// Reuse Pi's streaming, cancellation and timeout handling. The outer shell
	// receives only inert quoted argv, no startup hooks, and the same clean env.
	const local = createLocalBashOperations({ shellPath: "/bin/bash" });
	return {
		exec(command, cwd, options) {
			const spec = sandboxLaunch(
				command,
				cwd,
				grant?.checkout.directory,
				grant,
			);
			return local.exec(
				`exec ${[spec.file, ...spec.args].map(shellArgument).join(" ")}`,
				spec.cwd,
				{ ...options, env: spec.env },
			);
		},
	};
}

export function sandboxFilePath(
	cwd: string,
	input: unknown,
	operation: "read" | "edit" | "write",
): string {
	if (operation !== "read" && executionPolicy().profile === "read-only")
		throw new Error("File writes disabled by read-only profile.");
	const root = sandboxCheckout(cwd);
	if (typeof input !== "string" || !input)
		throw new Error("A project file path is required.");
	const filename = input.startsWith("file://") ? fileURLToPath(input) : input;
	const blocked = () =>
		new Error(
			"Project sandbox blocks protected files and writes outside the checkout.",
		);
	const candidate = path.resolve(
		fs.realpathSync(cwd),
		filename.startsWith("~/")
			? path.join(os.homedir(), filename.slice(2))
			: filename,
	);
	const check = (target: string) => {
		if (
			(operation !== "read" && !within(root, target)) ||
			protectedPath.test(target) ||
			within(path.resolve(getAgentDir()), target)
		)
			throw blocked();
	};
	check(candidate);
	let ancestor = candidate;
	while (true) {
		try {
			fs.lstatSync(ancestor);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			// Read and edit must not retry alternative spellings outside this check.
			if (operation !== "write")
				throw new Error(
					"Project sandbox requires an existing path as written.",
				);
			ancestor = path.dirname(ancestor);
		}
	}
	const resolved = path.resolve(
		fs.realpathSync(ancestor),
		path.relative(ancestor, candidate),
	);
	check(resolved);
	if (ancestor === candidate) {
		const entry = fs.statSync(resolved);
		if (!entry.isFile() || entry.nlink > 1) throw blocked();
	}
	return resolved;
}
