import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	projectSandboxEnabled,
	sandboxCheckout,
	sandboxLaunch,
} from "../extensions/project-sandbox.ts";
import { gitInspection } from "../extensions/project-sandbox-git.ts";

vi.mock("node:child_process", { spy: true });

const fixtures: string[] = [];

function layout() {
	const workspace = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "project-sandbox-layout-")),
	);
	fixtures.push(workspace);
	const root = path.join(workspace, "checkout");
	const cwd = path.join(root, "packages", "fixture");
	fs.mkdirSync(cwd, { recursive: true });
	return { workspace, root, cwd };
}

function reportGitPaths(root: string, directory: string, common = directory) {
	vi.mocked(execFileSync).mockImplementation((file, args) => {
		if (file === "/usr/bin/xcode-select") throw new Error("No developer SDK");
		assert.equal(path.basename(file), "git");
		const paths = new Map([
			["--show-toplevel", root],
			["--absolute-git-dir", directory],
			["--git-common-dir", common],
		]);
		return `${args?.flatMap((arg) => paths.get(arg) ?? []).join("\n")}\n`;
	});
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.mocked(execFileSync).mockReset();
	for (const fixture of fixtures.splice(0))
		fs.rmSync(fixture, { recursive: true, force: true });
});

test.each([
	["darwin", "0", true],
	["darwin", undefined, true],
	["linux", "1", false],
	["linux", undefined, false],
])(
	"sandbox selection on %s ignores the former setting %s",
	(platform, setting, enabled) => {
		const host = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(host);
		Object.defineProperty(process, "platform", { ...host, value: platform });
		try {
			vi.stubEnv("PI_PROJECT_SANDBOX", setting);
			assert.equal(projectSandboxEnabled(), enabled);
		} finally {
			Object.defineProperty(process, "platform", host);
		}
	},
);

describe.skipIf(process.platform !== "darwin")("sandbox layout", () => {
	test("rejects a reported enclosing root that is not the checkout", () => {
		const { workspace, root, cwd } = layout();
		const directory = path.join(root, ".git");
		fs.mkdirSync(directory);
		reportGitPaths(workspace, directory);
		assert.throws(() => sandboxCheckout(cwd), /requires a Git checkout/);
	});

	test("requires the linked worktree backlink to name the local gitfile", () => {
		const { workspace, root, cwd } = layout();
		const common = path.join(workspace, "main", ".git");
		const directory = path.join(common, "worktrees", "fixture");
		fs.mkdirSync(directory, { recursive: true });
		const gitfile = path.join(root, ".git");
		fs.writeFileSync(gitfile, `gitdir: ${directory}\n`);
		const other = path.join(workspace, "other-marker");
		fs.writeFileSync(other, "fixture");
		const backlink = path.join(directory, "gitdir");
		fs.writeFileSync(backlink, `${other}\n`);
		reportGitPaths(root, directory, common);
		assert.throws(() => sandboxCheckout(cwd), /requires a Git checkout/);
		fs.writeFileSync(backlink, `${gitfile}\n`);
		assert.equal(sandboxCheckout(cwd), root);
	});

	test("grants Homebrew runtime paths without granting the entire prefix", () => {
		vi.stubEnv("PI_PROJECT_SANDBOX_TOOLCHAINS", "");
		const { root, cwd } = layout();
		const directory = path.join(root, ".git");
		fs.mkdirSync(directory);
		reportGitPaths(root, directory);
		const profile = sandboxLaunch("true", cwd).args[1];
		for (const runtime of ["bin", "opt", "Cellar", "lib"])
			assert.ok(profile.includes(`(subpath "/opt/homebrew/${runtime}")`));
		for (const prefix of [
			"/opt/homebrew",
			"/opt/homebrew/etc",
			"/opt/homebrew/var",
		])
			assert.ok(!profile.includes(`(subpath ${JSON.stringify(prefix)})`));
	});
});

test("only grants privileged diff for repository-relative operands", () => {
	const cwd = "/checkout/packages/fixture";
	for (const command of [
		"git diff --stat /outside/fixture-a /outside/fixture-b",
		"git diff -- ../fixture-a fixture-b",
		"git diff -- fixture-a -",
	])
		assert.equal(gitInspection(command, cwd), undefined, command);
	for (const command of [
		"git diff",
		"git diff 'HEAD~1' HEAD",
		"git diff --cached -- 'fixture a' fixture-b",
	])
		assert.ok(gitInspection(command, cwd), command);
});
