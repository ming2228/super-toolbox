import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {execFileSync} from "node:child_process";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "git-repo-"));
	process.env.SQLITE_DIR = path.join(tmp, "sqlite");
});

afterEach(async () => {
	const {closeVaultDb} = await import("../src/utils/vaultDb.js");
	closeVaultDb();
	delete process.env.SQLITE_DIR;
	fs.rmSync(tmp, {recursive: true, force: true});
});

function initRepo(dir: string) {
	fs.mkdirSync(dir, {recursive: true});
	execFileSync("git", ["init"], {cwd: dir});
	execFileSync("git", ["config", "user.email", "t@example.com"], {cwd: dir});
	execFileSync("git", ["config", "user.name", "Test"], {cwd: dir});
}

describe("git repo store", () => {
	it("normalizes to the worktree root and rejects a duplicate path", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/git/repoStore.js");
		ensureVaultDb();
		const root = path.join(tmp, "app");
		initRepo(root);
		const canonicalRoot = fs.realpathSync.native(root);
		const nested = path.join(root, "src");
		fs.mkdirSync(nested);
		const created = await store.createGitRepo({path: nested});
		assert.equal(created.path, canonicalRoot);
		assert.equal(created.name, "app");
		await assert.rejects(store.createGitRepo({path: root}), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});
	});

	it("does not register a directory that is not a repository", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/git/repoStore.js");
		ensureVaultDb();
		const plain = path.join(tmp, "plain");
		fs.mkdirSync(plain);
		await assert.rejects(store.createGitRepo({path: plain}), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});
		assert.equal(store.listGitRepos().length, 0);
	});

	it("delete removes the row only", async () => {
		const {ensureVaultDb} = await import("../src/utils/vaultDb.js");
		const store = await import("../src/utils/git/repoStore.js");
		ensureVaultDb();
		const root = path.join(tmp, "keep");
		initRepo(root);
		const created = await store.createGitRepo({path: root, name: "Keep"});
		store.deleteGitRepo(created.id);
		assert.equal(fs.existsSync(root), true);
		assert.equal(store.listGitRepos().length, 0);
	});
});
