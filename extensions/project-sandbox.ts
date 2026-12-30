import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BashOperations,
	createLocalBashOperations,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
	gitInspection,
	gitInspectionPaths,
	resolveGitCheckout,
} from "./project-sandbox-git.ts";

const seatbelt = "/usr/bin/sandbox-exec";
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const stateKey = Symbol.for("@philprime/pi-extensions/project-sandbox-scratch");
const protectedName = /^(\.git|\.pi|\.env(?:\..*)?|\.npmrc|\.netrc)$/i;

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

export function sandboxLaunch(
	command: string,
	cwd: string,
	expectedRoot?: string,
) {
	const checkout = validatedCheckout(cwd);
	const { root } = checkout;
	if (expectedRoot !== undefined && root !== expectedRoot)
		throw new Error(
			"Project sandbox checkout changed since the background job was created.",
		);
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
	const bundle = developer?.endsWith(".app/Contents/Developer")
		? path.resolve(developer, "../..")
		: developer;
	const readRoots = [
		root,
		scratch,
		"/System/Library",
		"/usr/bin",
		"/usr/lib",
		"/usr/libexec",
		"/bin",
		"/sbin",
		"/usr/sbin",
		"/Library/Developer",
		"/Library/Apple/System/Library",
		// Include keg targets as well as the prefix's runtime entry points.
		...[
			"Cellar",
			"Frameworks",
			"bin",
			"include",
			"lib",
			"opt",
			"sbin",
			"share",
		].map((directory) => path.join("/opt/homebrew", directory)),
		"/usr/local/bin",
		"/usr/local/lib",
		path.resolve(nodeBin, "../lib/node_modules/npm"),
		...toolchains,
		...(bundle ? [bundle] : []),
	];
	const readableFiles = [
		"/",
		fs.realpathSync(process.execPath),
		path.join(nodeBin, "npm"),
		path.join(nodeBin, "npx"),
		"/Library/Preferences/com.apple.dt.Xcode.plist",
		"/dev/null",
		"/dev/urandom",
		"/dev/random",
	];
	const profile = [
		"(version 1)",
		"(allow default)",
		"(deny network*)",
		"(deny mach-lookup)",
		"(deny process-info* (require-not (target self)))",
		"(deny signal)",
		"(deny file-read*)",
		`(allow file-read* ${readRoots.map(subpath).join(" ")} ${readableFiles.map(literal).join(" ")})`,
		// Path traversal and system lookups need metadata, not contents.
		"(allow file-read-metadata)",
		// Seatbelt's regex engine does not honor inline case flags.
		'(deny file-read* (regex #"/[.]([gG][iI][tT]|[pP][iI]|[nN][pP][mM][rR][cC]|[nN][eE][tT][rR][cC])(/|$)|/[.][eE][nN][vV]([.]|/|$)"))',
		...(rgBinary
			? [`(allow file-read* ${literal(rg)} ${literal(rgBinary)})`]
			: []),
		...(metadata
			? [
					`(allow file-read* ${metadata.files.map(literal).join(" ")} ${metadata.directories.map(subpath).join(" ")})`,
					// Git config and attributes may name helpers. No other executable
					// gets to run with the Git metadata grant.
					`(deny process-exec* (require-not ${literal(git)}))`,
				]
			: []),
		"(deny file-write*)",
		`(allow file-write* ${subpath(scratch)} ${literal("/dev/null")})`,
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
				nodeBin,
				"/opt/homebrew/bin",
				"/usr/local/bin",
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

export function createSandboxBashOperations(): BashOperations {
	// Reuse Pi's streaming, cancellation and timeout handling. The outer shell
	// receives only inert quoted argv, no startup hooks, and the same clean env.
	const local = createLocalBashOperations({ shellPath: "/bin/bash" });
	return {
		exec(command, cwd, options) {
			const spec = sandboxLaunch(command, cwd);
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
	create: boolean,
): string {
	const root = sandboxCheckout(cwd);
	if (typeof input !== "string" || !input)
		throw new Error("A project file path is required.");
	const filename = input.startsWith("file://") ? fileURLToPath(input) : input;
	const blocked = () =>
		new Error(
			"Project sandbox blocks paths outside the checkout and protected files.",
		);
	if (filename === "~" || filename.startsWith("~/")) throw blocked();
	const candidate = path.resolve(fs.realpathSync(cwd), filename);
	const check = (target: string) => {
		if (
			!within(root, target) ||
			path
				.relative(root, target)
				.split(path.sep)
				.some((part) => protectedName.test(part))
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
			if (!create)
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
