import {beforeEach, afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {mergeBranch, readBranches, commitWorkingChanges} from "../src/utils/git/read.js";

let root: string;
function git(...args: string[]) {
	return execFileSync("git", args, {cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
}
function commit(text: string | Buffer) {
	fs.writeFileSync(path.join(root, "a.txt"), text);
	git("add", ".");
	git("commit", "-m", "change");
}
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "git-conflicts-"));
	git("init", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.invalid");
	commit("base\n");
	git("switch", "-c", "feature");
	commit("incoming\n");
	git("switch", "main");
	commit("current\n");
});
afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

it("reads three versions and stages an edited resolution for a two-parent merge commit", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "a.txt");
	assert.equal(conflict.ours?.text, "current\n");
	assert.equal(conflict.theirs?.text, "incoming\n");
	assert.equal(conflict.base?.text, "base\n");
	assert.match(conflict.baseMerge!, /\|{7}.*\nbase\n/);
	await api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "manual", content: "resolved\n"});
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "resolved\n");
	assert.deepEqual((await readBranches(root)).merge?.conflicts, []);
	await commitWorkingChanges(root, "解决冲突", "");
	assert.equal(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
});

it("rejects stale drafts, unresolved markers, and non-conflicted paths without writing", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "a.txt");
	await assert.rejects(api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "manual", content: conflict.working!}), /冲突标记/);
	fs.appendFileSync(path.join(root, "a.txt"), "external\n");
	await assert.rejects(api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "ours"}), /变化/);
	assert.match(fs.readFileSync(path.join(root, "a.txt"), "utf8"), /external/);
	await assert.rejects(api.readConflict(root, "../outside"), /路径/);
	await assert.rejects(api.readConflict(root, "missing"), /冲突/);
});

it("can accept an incoming deletion", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	git("switch", "feature");
	git("rm", "a.txt");
	git("commit", "-m", "delete");
	git("switch", "main");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "a.txt");
	assert.equal(conflict.theirs, null);
	await api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "theirs"});
	assert.equal(fs.existsSync(path.join(root, "a.txt")), false);
	assert.deepEqual((await readBranches(root)).merge?.conflicts, []);
});

it("can resolve a binary conflict by choosing the exact version", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	git("switch", "feature");
	commit(Buffer.from([0, 1, 2]));
	git("switch", "main");
	commit(Buffer.from([0, 3, 4]));
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "a.txt");
	assert.equal(conflict.theirs?.text, null);
	await api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "theirs"});
	assert.deepEqual(fs.readFileSync(path.join(root, "a.txt")), Buffer.from([0, 1, 2]));
});

it("does not follow a worktree symlink when saving a text resolution", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	await mergeBranch(root, "feature", "main");
	const outside = path.join(root, ".git", "outside-test");
	fs.writeFileSync(outside, "keep\n");
	fs.unlinkSync(path.join(root, "a.txt"));
	fs.symlinkSync(outside, path.join(root, "a.txt"));
	const conflict = await api.readConflict(root, "a.txt");
	await api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "manual", content: "safe\n"});
	assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
	assert.equal(fs.lstatSync(path.join(root, "a.txt")).isSymbolicLink(), false);
});

it("stages only the selected conflict when its filename contains pathspec characters", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	git("switch", "feature");
	fs.writeFileSync(path.join(root, "*.txt"), "incoming\n");
	git("add", "."); git("commit", "-m", "incoming literal filename");
	git("switch", "main");
	fs.writeFileSync(path.join(root, "*.txt"), "current\n");
	git("add", "."); git("commit", "-m", "current literal filename");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "*.txt");
	await api.resolveConflict(root, {path: "*.txt", version: conflict.version, choice: "ours"});
	assert.deepEqual((await readBranches(root)).merge?.conflicts, ["a.txt"]);
});

it("rejects symlinked parent directories even when they point inside the worktree", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	git("switch", "feature");
	fs.mkdirSync(path.join(root, "dir")); fs.writeFileSync(path.join(root, "dir/config"), "incoming\n");
	git("add", "."); git("commit", "-m", "feature directory");
	git("switch", "main");
	fs.mkdirSync(path.join(root, "dir")); fs.writeFileSync(path.join(root, "dir/config"), "current\n");
	git("add", "."); git("commit", "-m", "main directory");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "dir/config");
	const before = fs.readFileSync(path.join(root, ".git/config"), "utf8");
	fs.renameSync(path.join(root, "dir"), path.join(root, "held"));
	fs.symlinkSync(".git", path.join(root, "dir"));
	await assert.rejects(api.readConflict(root, "dir/config"), /路径/);
	await assert.rejects(api.resolveConflict(root, {path: "dir/config", version: conflict.version, choice: "ours"}), /路径/);
	assert.equal(fs.readFileSync(path.join(root, ".git/config"), "utf8"), before);
});

it("serves conflict data and reports stale saves as 409 through the HTTP API", async () => {
	const {default: Fastify} = await import("fastify");
	const {gitRoutes} = await import("../src/routes/git.js");
	const {ensureVaultDb, closeVaultDb} = await import("../src/utils/vaultDb.js");
	process.env.SQLITE_DIR = path.join(root, ".git", "test-db");
	const app = Fastify();
	try {
		ensureVaultDb();
		await app.register(gitRoutes);
		const id = (await app.inject({method: "POST", url: "/repos", payload: {path: root}})).json().result.id;
		await mergeBranch(root, "feature", "main");
		assert.equal((await app.inject(`/repos/${id}/conflict`)).json().code, 400);
		const snapshot = (await app.inject(`/repos/${id}/conflict?path=a.txt`)).json().result;
		assert.equal(snapshot.ours.text, "current\n");
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/conflict/resolve`, payload: {}})).json().code, 400);
		const stale = await app.inject({method: "POST", url: `/repos/${id}/conflict/resolve`, payload: {path: "a.txt", version: "old", choice: "ours"}});
		assert.equal(stale.json().code, 409);
		const resolved = await app.inject({method: "POST", url: `/repos/${id}/conflict/resolve`, payload: {path: "a.txt", version: snapshot.version, choice: "manual", content: "combined\n"}});
		assert.equal(resolved.json().code, 200);
		assert.deepEqual(resolved.json().result.merge.conflicts, []);
	} finally {
		await app.close(); closeVaultDb(); delete process.env.SQLITE_DIR;
	}
});

it("rejects unresolved markers using the file's configured marker size", async () => {
	const api = await import("../src/utils/git/conflicts.js");
	fs.writeFileSync(path.join(root, ".git/info/attributes"), "a.txt conflict-marker-size=5\n");
	await mergeBranch(root, "feature", "main");
	const conflict = await api.readConflict(root, "a.txt");
	assert.match(conflict.working!, /^<<<<< /m);
	await assert.rejects(api.resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "manual", content: conflict.working!}), /冲突标记/);
	assert.equal(conflict.markerSize, 5);
});
